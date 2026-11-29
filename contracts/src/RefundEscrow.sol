// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice EIP-3009 (USDC-style) signed transfers. tUSD8 on Aevum implements this.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title RefundEscrow
/// @notice Refundable stablecoin checkout: the buyer (or the buyer's AI agent) pays into escrow and keeps an
///         "undo button" until the order's window ends. The merchant can sell the order's release claim to an
///         AdvancePool to be paid at once; a merchant bond, held here, protects the pool against refunds.
///
/// @dev Design rules (see eng-plan.md):
///      - No owner, no pause, no upgrade. refund / dispute / resolve / expireDispute / release always work.
///      - Every token movement happens in this contract. The only external calls are to `token`.
///      - The buyer's full payment stays here until settlement, so a buyer refund is always funded.
///        The bond only protects the pool's advance. Buyer disputes are never blocked (17A).
///      - A refund the merchant chooses to make on an advanced order must be fully bond-covered, otherwise
///        a merchant could pay itself, take the advance and refund itself.
///
///      Order lifecycle:
///
///                payWithAuthorization / pay
///        (none) ───────────────────────────► Paid ── release() after windowEnd ──► Settled
///                                             │ │
///                       refund(remaining) ◄───┘ └── dispute() before windowEnd ──► Disputed
///                             │                                                   │   │
///                             ▼                              resolve(bps) ◄───────┘   └── expireDispute()
///                          Settled                                │                       after deadline
///                                                                 ▼                       (full refund)
///                                                              Settled
///      Partial refunds keep the state; `refunded` grows.
contract RefundEscrow is EIP712 {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------- types

    /// @notice A price quote signed by the merchant's registered quote key.
    struct Quote {
        address merchant;
        bytes32 orderId;
        address buyer;
        address refundTo;
        address arbiter;
        uint256 amount;
        uint64 window;
        uint64 expiry;
    }

    enum State {
        None,
        Paid,
        Disputed,
        Settled
    }

    struct Order {
        address merchant;
        address buyer;
        address refundTo;
        address arbiter;
        address claimHolder; // merchant, or `pool` after an advance
        uint64 windowEnd;
        uint64 disputeDeadline;
        State state;
        uint256 amount;
        uint256 refunded;
        uint256 advancedCost; // what the pool paid for the part of the claim still outstanding
        uint256 lockedBond; // bond locked for this order while disputed
    }

    struct Bond {
        uint256 total;
        uint256 locked;
    }

    struct Operator {
        uint128 perRefundCap;
        uint128 dailyCap;
        uint64 validUntil;
        uint64 day;
        uint128 spentToday;
    }

    // ---------------------------------------------------------------- constants & immutables

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address merchant,bytes32 orderId,address buyer,address refundTo,address arbiter,uint256 amount,uint64 window,uint64 expiry)"
    );
    uint256 public constant BPS = 10_000;
    uint64 public constant MAX_WINDOW = 30 days;

    IERC20 public immutable token;
    /// @notice The only address allowed to buy release claims.
    address public immutable pool;
    /// @notice Free bond a merchant must keep against everything the pool has advanced to it.
    uint256 public immutable coverageBps;
    /// @notice How long an arbiter has to resolve a dispute before anyone can expire it as a full refund.
    uint64 public immutable disputePeriod;

    // ---------------------------------------------------------------- storage

    mapping(bytes32 key => Order) private _orders;
    mapping(address merchant => address) public quoteSigner;
    mapping(address merchant => Bond) private _bonds;
    mapping(address merchant => uint256) public advancedCost;
    /// @notice Sum of `advancedCost` over all merchants: the pool's outstanding claims at cost.
    uint256 public totalAdvancedCost;
    mapping(address merchant => mapping(address operator => Operator)) private _operators;

    // ---------------------------------------------------------------- events

    event QuoteSignerSet(address indexed merchant, address indexed signer);
    event Paid(
        bytes32 indexed key,
        address indexed merchant,
        bytes32 indexed orderId,
        address buyer,
        address refundTo,
        address arbiter,
        uint256 amount,
        uint64 windowEnd
    );
    event Refunded(bytes32 indexed key, address indexed by, uint256 amount, uint256 slashed, uint256 shortfall);
    event Disputed(bytes32 indexed key, uint64 deadline, uint256 locked);
    event Resolved(bytes32 indexed key, uint256 refundAmount, uint256 releasedAmount, bool expired);
    event Released(bytes32 indexed key, address indexed to, uint256 amount);
    event ClaimAssigned(bytes32 indexed key, address indexed merchant, uint256 cost);
    event BondDeposited(address indexed merchant, uint256 amount);
    event BondWithdrawn(address indexed merchant, uint256 amount);
    event OperatorSet(
        address indexed merchant, address indexed operator, uint128 perRefundCap, uint128 dailyCap, uint64 validUntil
    );
    event OperatorRevoked(address indexed merchant, address indexed operator);

    // ---------------------------------------------------------------- errors

    error ZeroAddress();
    error BadConfig();
    error InvalidQuote();
    error QuoteExpired();
    error BadWindow();
    error ZeroAmount();
    error AlreadyPaid(bytes32 key);
    error NotBuyer();
    error UnknownOrder(bytes32 key);
    error WrongState(State state);
    error WindowOpen(uint64 windowEnd);
    error WindowClosed(uint64 windowEnd);
    error DisputeOpen(uint64 deadline);
    error NotArbiter();
    error NotRefunder();
    error RefundTooLarge(uint256 remaining);
    error OperatorExpired();
    error OperatorCapExceeded(uint256 cap);
    error DailyRefundCapExceeded(uint256 remainingToday);
    error InsufficientFreeBond(uint256 free, uint256 needed);
    error NotPool();
    error NotMerchant();
    error AlreadyAdvanced();
    error CostTooHigh();

    // ---------------------------------------------------------------- constructor

    /// @param pool_ AdvancePool address. Deploy scripts precompute it, since the pool needs this address too.
    constructor(IERC20 token_, address pool_, uint256 coverageBps_, uint64 disputePeriod_)
        EIP712("RefundEscrow", "1")
    {
        if (address(token_) == address(0) || pool_ == address(0)) revert ZeroAddress();
        if (coverageBps_ > BPS || disputePeriod_ == 0) revert BadConfig();
        token = token_;
        pool = pool_;
        coverageBps = coverageBps_;
        disputePeriod = disputePeriod_;
    }

    // ---------------------------------------------------------------- merchant setup

    /// @notice Register (or rotate, or clear with address(0)) the key that signs your price quotes.
    /// @dev A leaked quote key can only create orders that pay this merchant, so it is safe to keep on a server.
    function setQuoteSigner(address signer) external {
        quoteSigner[msg.sender] = signer;
        emit QuoteSignerSet(msg.sender, signer);
    }

    /// @notice Allow `operator` (e.g. an AI agent's key) to refund your orders, within caps, until `validUntil`.
    /// @dev Refunds always go to the order's `refundTo`, so an operator can never send money anywhere else.
    function setRefundOperator(address operator, uint128 perRefundCap, uint128 dailyCap, uint64 validUntil) external {
        if (operator == address(0)) revert ZeroAddress();
        if (validUntil <= block.timestamp || perRefundCap == 0 || dailyCap < perRefundCap) revert BadConfig();
        _operators[msg.sender][operator] =
            Operator({perRefundCap: perRefundCap, dailyCap: dailyCap, validUntil: validUntil, day: 0, spentToday: 0});
        emit OperatorSet(msg.sender, operator, perRefundCap, dailyCap, validUntil);
    }

    /// @notice Instantly stop `operator` from refunding your orders.
    function revokeRefundOperator(address operator) external {
        delete _operators[msg.sender][operator];
        emit OperatorRevoked(msg.sender, operator);
    }

    /// @notice Add to your bond. Requires a prior `approve` of `amount`.
    function depositBond(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        _bonds[msg.sender].total += amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit BondDeposited(msg.sender, amount);
    }

    /// @notice Withdraw free bond, keeping `coverageBps` of everything currently advanced to you.
    function withdrawBond(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        uint256 free = freeBond(msg.sender);
        uint256 needed = amount + requiredBond(msg.sender);
        if (free < needed) revert InsufficientFreeBond(free, needed);
        _bonds[msg.sender].total -= amount;
        token.safeTransfer(msg.sender, amount);
        emit BondWithdrawn(msg.sender, amount);
    }

    // ---------------------------------------------------------------- paying

    /// @notice Pay a quote with an EIP-3009 `ReceiveWithAuthorization` signed by `quote.buyer` (gasless via relayer).
    /// @dev The signed nonce must be `quoteDigest(quote)`, so the buyer's signature is bound to every term of this
    ///      exact quote (arbiter, window, refundTo...) and a relayer can't pair it with another quote.
    function payWithAuthorization(
        Quote calldata quote,
        bytes calldata quoteSig,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (bytes32 key) {
        bytes32 digest;
        (key, digest) = _open(quote, quoteSig);
        IERC3009(address(token)).receiveWithAuthorization(
            quote.buyer, address(this), quote.amount, validAfter, validBefore, digest, v, r, s
        );
    }

    /// @notice Pay a quote directly (buyer pays gas). Requires a prior `approve` of `quote.amount`.
    function pay(Quote calldata quote, bytes calldata quoteSig) external returns (bytes32 key) {
        if (msg.sender != quote.buyer) revert NotBuyer();
        (key,) = _open(quote, quoteSig);
        token.safeTransferFrom(msg.sender, address(this), quote.amount);
    }

    // ---------------------------------------------------------------- refunds & disputes

    /// @notice Refund `amount` of an order to its `refundTo`. Callable by the merchant or one of its operators.
    /// @dev On an advanced order the pool is repaid from the bond. A refund the merchant chooses to make must be
    ///      fully bond-covered.
    function refund(address merchant, bytes32 orderId, uint256 amount) external {
        bytes32 key = orderKey(merchant, orderId);
        Order storage o = _live(key);
        if (msg.sender != merchant) _useOperator(merchant, msg.sender, amount);
        _refund(key, o, amount, false);
    }

    /// @notice Open a dispute before the window ends. Only the buyer or its `refundTo` can do this. Never blocked.
    function dispute(address merchant, bytes32 orderId) external {
        bytes32 key = orderKey(merchant, orderId);
        Order storage o = _live(key);
        if (msg.sender != o.buyer && msg.sender != o.refundTo) revert NotBuyer();
        if (o.state != State.Paid) revert WrongState(o.state);
        if (block.timestamp >= o.windowEnd) revert WindowClosed(o.windowEnd);

        o.state = State.Disputed;
        o.disputeDeadline = uint64(block.timestamp) + disputePeriod;

        uint256 locked;
        if (o.advancedCost > 0) {
            // Lock what the bond can cover for this order. Any uncovered part is pool risk, bounded by the
            // pool's allowlist and per-merchant cap.
            locked = Math.min(freeBond(o.merchant), o.advancedCost);
            o.lockedBond = locked;
            _bonds[o.merchant].locked += locked;
        }
        emit Disputed(key, o.disputeDeadline, locked);
    }

    /// @notice Arbiter decision: refund `refundBps` of what remains to the buyer, release the rest to the claim holder.
    function resolve(address merchant, bytes32 orderId, uint256 refundBps) external {
        bytes32 key = orderKey(merchant, orderId);
        Order storage o = _live(key);
        if (msg.sender != o.arbiter) revert NotArbiter();
        if (o.state != State.Disputed) revert WrongState(o.state);
        if (refundBps > BPS) revert BadConfig();
        _settleDispute(key, o, refundBps, false);
    }

    /// @notice After the dispute deadline, anyone can settle an unresolved dispute as a full refund.
    function expireDispute(address merchant, bytes32 orderId) external {
        bytes32 key = orderKey(merchant, orderId);
        Order storage o = _live(key);
        if (o.state != State.Disputed) revert WrongState(o.state);
        if (block.timestamp < o.disputeDeadline) revert DisputeOpen(o.disputeDeadline);
        _settleDispute(key, o, BPS, true);
    }

    /// @notice After the window, with no open dispute, pay what remains to the claim holder. Anyone can call.
    function release(address merchant, bytes32 orderId) external {
        bytes32 key = orderKey(merchant, orderId);
        Order storage o = _live(key);
        if (o.state != State.Paid) revert WrongState(o.state);
        if (block.timestamp < o.windowEnd) revert WindowOpen(o.windowEnd);
        _payClaim(key, o);
    }

    // ---------------------------------------------------------------- pool

    /// @notice Called by AdvancePool when `merchant` sells this order's release claim for `cost`.
    /// @dev The pool pays the merchant; this contract only records the claim and enforces bond coverage.
    function assignClaim(address merchant, bytes32 orderId, uint256 cost) external {
        if (msg.sender != pool) revert NotPool();
        bytes32 key = orderKey(merchant, orderId);
        Order storage o = _live(key);
        if (o.state != State.Paid) revert WrongState(o.state);
        if (o.claimHolder != merchant) revert AlreadyAdvanced();
        if (block.timestamp >= o.windowEnd) revert WindowClosed(o.windowEnd);
        if (cost == 0 || cost > o.amount - o.refunded) revert CostTooHigh();

        uint256 newAdvanced = advancedCost[merchant] + cost;
        uint256 needed = Math.mulDiv(newAdvanced, coverageBps, BPS, Math.Rounding.Ceil);
        uint256 free = freeBond(merchant);
        if (free < needed) revert InsufficientFreeBond(free, needed);

        o.claimHolder = pool;
        o.advancedCost = cost;
        advancedCost[merchant] = newAdvanced;
        totalAdvancedCost += cost;
        emit ClaimAssigned(key, merchant, cost);
    }

    // ---------------------------------------------------------------- views

    function orderKey(address merchant, bytes32 orderId) public pure returns (bytes32) {
        return keccak256(abi.encode(merchant, orderId));
    }

    function orderOf(address merchant, bytes32 orderId) external view returns (Order memory) {
        return _orders[orderKey(merchant, orderId)];
    }

    function quoteDigest(Quote calldata quote) public view returns (bytes32) {
        return _hashTypedDataV4(_hashQuote(quote));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function bondOf(address merchant) external view returns (uint256 total, uint256 locked) {
        Bond storage b = _bonds[merchant];
        return (b.total, b.locked);
    }

    function freeBond(address merchant) public view returns (uint256) {
        Bond storage b = _bonds[merchant];
        return b.total - b.locked;
    }

    /// @notice Free bond the merchant must keep for what is currently advanced.
    function requiredBond(address merchant) public view returns (uint256) {
        return Math.mulDiv(advancedCost[merchant], coverageBps, BPS, Math.Rounding.Ceil);
    }

    function operatorOf(address merchant, address operator) external view returns (Operator memory) {
        return _operators[merchant][operator];
    }

    // ---------------------------------------------------------------- internals

    function _open(Quote calldata q, bytes calldata quoteSig) private returns (bytes32 key, bytes32 digest) {
        if (q.amount == 0) revert ZeroAmount();
        if (q.merchant == address(0) || q.buyer == address(0) || q.refundTo == address(0) || q.arbiter == address(0))
        {
            revert ZeroAddress();
        }
        if (q.window == 0 || q.window > MAX_WINDOW) revert BadWindow();
        if (block.timestamp > q.expiry) revert QuoteExpired();

        digest = _hashTypedDataV4(_hashQuote(q));
        address signer = quoteSigner[q.merchant];
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, quoteSig);
        if (signer == address(0) || err != ECDSA.RecoverError.NoError || recovered != signer) revert InvalidQuote();

        key = orderKey(q.merchant, q.orderId);
        if (_orders[key].state != State.None) revert AlreadyPaid(key);

        uint64 windowEnd = uint64(block.timestamp) + q.window;
        _orders[key] = Order({
            merchant: q.merchant,
            buyer: q.buyer,
            refundTo: q.refundTo,
            arbiter: q.arbiter,
            claimHolder: q.merchant,
            windowEnd: windowEnd,
            disputeDeadline: 0,
            state: State.Paid,
            amount: q.amount,
            refunded: 0,
            advancedCost: 0,
            lockedBond: 0
        });
        emit Paid(key, q.merchant, q.orderId, q.buyer, q.refundTo, q.arbiter, q.amount, windowEnd);
    }

    function _hashQuote(Quote calldata q) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                QUOTE_TYPEHASH, q.merchant, q.orderId, q.buyer, q.refundTo, q.arbiter, q.amount, q.window, q.expiry
            )
        );
    }

    function _live(bytes32 key) private view returns (Order storage o) {
        o = _orders[key];
        if (o.state == State.None) revert UnknownOrder(key);
        if (o.state == State.Settled) revert WrongState(State.Settled);
    }

    function _useOperator(address merchant, address operator, uint256 amount) private {
        Operator storage op = _operators[merchant][operator];
        if (op.validUntil == 0) revert NotRefunder();
        if (block.timestamp > op.validUntil) revert OperatorExpired();
        if (amount > op.perRefundCap) revert OperatorCapExceeded(op.perRefundCap);
        uint64 today = uint64(block.timestamp / 1 days);
        if (op.day != today) {
            op.day = today;
            op.spentToday = 0;
        }
        uint256 left = op.dailyCap - op.spentToday;
        if (amount > left) revert DailyRefundCapExceeded(left);
        op.spentToday += uint128(amount);
    }

    /// @dev Refund `amount` to the buyer. If the pool holds the claim, repay its share of cost from the bond:
    ///      locked bond first, then free bond. `allowShortfall` is true only on buyer-initiated paths (17A).
    function _refund(bytes32 key, Order storage o, uint256 amount, bool allowShortfall) private {
        if (amount == 0) revert ZeroAmount();
        uint256 remaining = o.amount - o.refunded;
        if (amount > remaining) revert RefundTooLarge(remaining);

        uint256 slashed;
        uint256 shortfall;
        if (o.advancedCost > 0) {
            uint256 costShare = amount == remaining ? o.advancedCost : Math.mulDiv(o.advancedCost, amount, remaining);
            Bond storage b = _bonds[o.merchant];

            uint256 fromLocked = Math.min(costShare, o.lockedBond);
            uint256 fromFree = Math.min(costShare - fromLocked, b.total - b.locked);
            if (!allowShortfall && fromLocked + fromFree < costShare) {
                revert InsufficientFreeBond(b.total - b.locked, costShare - fromLocked);
            }
            slashed = fromLocked + fromFree;
            shortfall = costShare - slashed;

            o.lockedBond -= fromLocked;
            b.locked -= fromLocked;
            b.total -= slashed;
            o.advancedCost -= costShare;
            advancedCost[o.merchant] -= costShare;
            totalAdvancedCost -= costShare;
        }

        o.refunded += amount;
        if (o.refunded == o.amount) _settle(o);

        if (slashed > 0) token.safeTransfer(pool, slashed);
        token.safeTransfer(o.refundTo, amount);
        emit Refunded(key, msg.sender, amount, slashed, shortfall);
    }

    function _settleDispute(bytes32 key, Order storage o, uint256 refundBps, bool expired) private {
        uint256 remaining = o.amount - o.refunded;
        uint256 refundAmount = Math.mulDiv(remaining, refundBps, BPS);
        if (refundAmount > 0) _refund(key, o, refundAmount, true);
        uint256 released = 0;
        if (o.state != State.Settled) released = _payClaim(key, o);
        emit Resolved(key, refundAmount, released, expired);
    }

    /// @dev Pay what remains to the claim holder and settle the order.
    function _payClaim(bytes32 key, Order storage o) private returns (uint256 amount) {
        amount = o.amount - o.refunded;
        address to = o.claimHolder;
        if (o.advancedCost > 0) {
            advancedCost[o.merchant] -= o.advancedCost;
            totalAdvancedCost -= o.advancedCost;
            o.advancedCost = 0;
        }
        _settle(o);
        token.safeTransfer(to, amount);
        emit Released(key, to, amount);
    }

    /// @dev Mark settled and unlock any bond still locked for this order.
    function _settle(Order storage o) private {
        o.state = State.Settled;
        if (o.lockedBond > 0) {
            _bonds[o.merchant].locked -= o.lockedBond;
            o.lockedBond = 0;
        }
    }
}
