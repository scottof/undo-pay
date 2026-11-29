// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {RefundEscrow} from "./RefundEscrow.sol";

/// @title AdvancePool
/// @notice Pays merchants now for refundable orders. A merchant sells an order's release claim to the pool for
///         `remaining x (1 - fee)`; when the window ends the escrow pays the pool the full remaining amount.
///         Refunds on advanced orders are repaid to the pool from the merchant's bond, held in RefundEscrow.
///
/// @dev MVP: owner-funded (no outside LP shares yet, see TODOS.md). The owner can pause NEW advances and manage
///      the merchant allowlist, per-merchant caps, approved arbiters and the fee. Nothing here can stop a buyer's
///      refund or a release: those live in the immutable escrow.
///
///      Worst-case loss per merchant (a merchant paying itself and disputing, with an absent arbiter) is
///      `cap x (1 - coverage)`. The allowlist and caps bound it.
///
///        merchant ──advance(orderId)──► AdvancePool ──assignClaim──► RefundEscrow (checks coverage, records claim)
///                 ◄────── cost ─────────┘
///        RefundEscrow ── release / bond slash ──► AdvancePool
contract AdvancePool is Ownable, Pausable {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_FEE_BPS = 1_000; // 10%

    IERC20 public immutable token;
    RefundEscrow public immutable escrow;

    uint256 public feeBps;
    /// @notice Max outstanding advanced cost per merchant. Zero means not allowlisted.
    mapping(address merchant => uint256) public capOf;
    mapping(address arbiter => bool) public approvedArbiter;

    event Advanced(address indexed merchant, bytes32 indexed orderId, uint256 cost, uint256 fee);
    event MerchantCapSet(address indexed merchant, uint256 cap);
    event ArbiterSet(address indexed arbiter, bool approved);
    event FeeSet(uint256 feeBps);
    event Funded(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error FeeTooHigh();
    error NotAllowlisted();
    error ArbiterNotApproved(address arbiter);
    error CapExceeded(uint256 cap, uint256 wouldBe);
    error InsufficientLiquidity(uint256 available, uint256 needed);

    constructor(IERC20 token_, RefundEscrow escrow_, address owner_, uint256 feeBps_) Ownable(owner_) {
        if (address(token_) == address(0) || address(escrow_) == address(0)) revert ZeroAddress();
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        token = token_;
        escrow = escrow_;
        feeBps = feeBps_;
    }

    // ---------------------------------------------------------------- merchant

    /// @notice Sell your order's release claim and get paid now. Callable by the order's merchant only.
    function advance(bytes32 orderId) external whenNotPaused returns (uint256 cost) {
        address merchant = msg.sender;
        uint256 cap = capOf[merchant];
        if (cap == 0) revert NotAllowlisted();

        RefundEscrow.Order memory o = escrow.orderOf(merchant, orderId);
        if (!approvedArbiter[o.arbiter]) revert ArbiterNotApproved(o.arbiter);

        uint256 remaining = o.amount - o.refunded;
        cost = quoteAdvance(remaining);
        if (cost == 0) revert ZeroAmount();

        uint256 wouldBe = escrow.advancedCost(merchant) + cost;
        if (wouldBe > cap) revert CapExceeded(cap, wouldBe);
        uint256 available = token.balanceOf(address(this));
        if (available < cost) revert InsufficientLiquidity(available, cost);

        // The escrow checks the order state, the window, double advances and the merchant's bond coverage.
        escrow.assignClaim(merchant, orderId, cost);
        token.safeTransfer(merchant, cost);
        emit Advanced(merchant, orderId, cost, remaining - cost);
    }

    /// @notice What the pool pays now for an order with `remaining` tUSD8 still in escrow.
    function quoteAdvance(uint256 remaining) public view returns (uint256) {
        return remaining * (BPS - feeBps) / BPS;
    }

    // ---------------------------------------------------------------- views

    /// @notice Idle liquidity plus outstanding claims at cost.
    function totalAssets() external view returns (uint256) {
        return token.balanceOf(address(this)) + escrow.totalAdvancedCost();
    }

    // ---------------------------------------------------------------- owner

    function setMerchantCap(address merchant, uint256 cap) external onlyOwner {
        if (merchant == address(0)) revert ZeroAddress();
        capOf[merchant] = cap;
        emit MerchantCapSet(merchant, cap);
    }

    function setArbiter(address arbiter, bool approved) external onlyOwner {
        if (arbiter == address(0)) revert ZeroAddress();
        approvedArbiter[arbiter] = approved;
        emit ArbiterSet(arbiter, approved);
    }

    /// @notice Applies to new advances only.
    function setFee(uint256 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    /// @notice Stop new advances. Releases, refunds and slashes to the pool keep working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Add liquidity. Requires a prior `approve`.
    function fund(uint256 amount) external onlyOwner {
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount);
    }

    /// @notice Withdraw idle liquidity (outstanding claims come back via the escrow).
    function withdraw(address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        token.safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }
}
