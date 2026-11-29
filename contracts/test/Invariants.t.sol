// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RefundEscrow} from "../src/RefundEscrow.sol";
import {AdvancePool} from "../src/AdvancePool.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @dev Drives random sequences of every user action against the real pair. Actions that the contracts
///      reject (wrong state, window, bond...) are simply skipped: the invariants must hold either way.
contract Handler is Test {
    MockUSD8 public token;
    RefundEscrow public escrow;
    AdvancePool public pool;

    address public poolOwner;
    address[2] public merchants;
    address public arbiter;
    address public agent = makeAddr("agent");
    uint256 public buyerKey;
    address public buyer;
    uint256 public quoteKey;

    struct Ref {
        address merchant;
        bytes32 orderId;
    }

    Ref[] public refs;
    uint256 public nonce;
    mapping(bytes32 => uint256) public hits;

    constructor(
        MockUSD8 token_,
        RefundEscrow escrow_,
        AdvancePool pool_,
        address poolOwner_,
        address[2] memory merchants_,
        address arbiter_,
        uint256 buyerKey_,
        uint256 quoteKey_
    ) {
        token = token_;
        escrow = escrow_;
        pool = pool_;
        poolOwner = poolOwner_;
        merchants = merchants_;
        arbiter = arbiter_;
        buyerKey = buyerKey_;
        buyer = vm.addr(buyerKey_);
        quoteKey = quoteKey_;
    }

    function refCount() external view returns (uint256) {
        return refs.length;
    }

    function _ref(uint256 seed) internal view returns (Ref memory r, bool ok) {
        if (refs.length == 0) return (r, false);
        return (refs[seed % refs.length], true);
    }

    function pay(uint256 merchantSeed, uint256 amount, uint64 window) external {
        address m = merchants[merchantSeed % 2];
        amount = bound(amount, 1, 2e6);
        window = uint64(bound(window, 1 minutes, 1 days));
        bytes32 orderId = keccak256(abi.encode("inv", nonce++));
        RefundEscrow.Quote memory q = RefundEscrow.Quote({
            merchant: m,
            orderId: orderId,
            buyer: buyer,
            refundTo: buyer,
            arbiter: arbiter,
            amount: amount,
            window: window,
            expiry: uint64(block.timestamp + 1 hours)
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(quoteKey, escrow.quoteDigest(q));
        if (token.balanceOf(buyer) < amount) return;
        vm.startPrank(buyer);
        token.approve(address(escrow), amount);
        escrow.pay(q, abi.encodePacked(r, s, v));
        vm.stopPrank();
        refs.push(Ref(m, orderId));
    }

    function advance(uint256 seed) external {
        (Ref memory r, bool ok) = _ref(seed);
        if (!ok) return;
        vm.prank(r.merchant);
        try pool.advance(r.orderId) {
            hits["advance"]++;
            // coverage must hold right after every advance
            assertGe(escrow.freeBond(r.merchant), escrow.requiredBond(r.merchant), "coverage after advance");
        } catch {}
    }

    function refundByMerchant(uint256 seed, uint256 amount) external {
        (Ref memory r, bool ok) = _ref(seed);
        if (!ok) return;
        RefundEscrow.Order memory o = escrow.orderOf(r.merchant, r.orderId);
        if (o.amount == o.refunded) return;
        amount = bound(amount, 1, o.amount - o.refunded);
        vm.prank(r.merchant);
        try escrow.refund(r.merchant, r.orderId, amount) {} catch {}
    }

    function refundByAgent(uint256 seed, uint256 amount) external {
        (Ref memory r, bool ok) = _ref(seed);
        if (!ok) return;
        amount = bound(amount, 1, 2e6);
        vm.prank(agent);
        try escrow.refund(r.merchant, r.orderId, amount) {
            hits["agentRefund"]++;
        } catch {}
    }

    function dispute(uint256 seed) external {
        (Ref memory r, bool ok) = _ref(seed);
        if (!ok) return;
        vm.prank(buyer);
        try escrow.dispute(r.merchant, r.orderId) {
            hits["dispute"]++;
        } catch {}
    }

    function resolve(uint256 seed, uint256 bps) external {
        (Ref memory r, bool ok) = _ref(seed);
        if (!ok) return;
        bps = bound(bps, 0, 10_000);
        vm.prank(arbiter);
        try escrow.resolve(r.merchant, r.orderId, bps) {
            hits["resolve"]++;
        } catch {}
    }

    function expire(uint256 seed) external {
        (Ref memory r, bool ok) = _ref(seed);
        if (!ok) return;
        try escrow.expireDispute(r.merchant, r.orderId) {
            hits["expire"]++;
        } catch {}
    }

    function release(uint256 seed) external {
        (Ref memory r, bool ok) = _ref(seed);
        if (!ok) return;
        try escrow.release(r.merchant, r.orderId) {
            hits["release"]++;
        } catch {}
    }

    function depositBond(uint256 merchantSeed, uint256 amount) external {
        address m = merchants[merchantSeed % 2];
        amount = bound(amount, 1, 2e6);
        if (token.balanceOf(m) < amount) return;
        vm.prank(m);
        escrow.depositBond(amount);
    }

    function withdrawBond(uint256 merchantSeed, uint256 amount) external {
        address m = merchants[merchantSeed % 2];
        amount = bound(amount, 1, 2e6);
        vm.prank(m);
        try escrow.withdrawBond(amount) {
            assertGe(escrow.freeBond(m), escrow.requiredBond(m), "coverage after withdraw");
        } catch {}
    }

    function setAgent(uint256 merchantSeed, uint128 perRefund) external {
        address m = merchants[merchantSeed % 2];
        perRefund = uint128(bound(perRefund, 1, 1e6));
        vm.prank(m);
        escrow.setRefundOperator(agent, perRefund, perRefund * 2, uint64(block.timestamp + 1 days));
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 2 days));
    }
}

contract InvariantsTest is Test {
    MockUSD8 token;
    RefundEscrow escrow;
    AdvancePool pool;
    Handler handler;

    address poolOwner = makeAddr("poolOwner");
    address arbiter = makeAddr("arbiter");
    address[2] merchants = [makeAddr("m0"), makeAddr("m1")];
    address buyer;
    uint256 supply;

    function setUp() public {
        vm.warp(1_700_000_000);
        token = new MockUSD8();
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        pool = new AdvancePool(IERC20(address(token)), RefundEscrow(predicted), poolOwner, 100);
        escrow = new RefundEscrow(IERC20(address(token)), address(pool), 2_500, 15 minutes);

        (, uint256 buyerKey) = makeAddrAndKey("buyer");
        (address quoteSigner, uint256 quoteKey) = makeAddrAndKey("quote-key");
        buyer = vm.addr(buyerKey);
        handler = new Handler(token, escrow, pool, poolOwner, merchants, arbiter, buyerKey, quoteKey);

        token.mint(buyer, 50e6);
        token.mint(poolOwner, 20e6);
        vm.startPrank(poolOwner);
        token.approve(address(pool), type(uint256).max);
        pool.fund(20e6);
        pool.setArbiter(arbiter, true);
        vm.stopPrank();
        for (uint256 i; i < 2; i++) {
            token.mint(merchants[i], 10e6);
            vm.prank(merchants[i]);
            token.approve(address(escrow), type(uint256).max);
            vm.prank(merchants[i]);
            escrow.setQuoteSigner(quoteSigner);
            vm.prank(poolOwner);
            pool.setMerchantCap(merchants[i], 8e6);
            // Start bonded with an agent, so advances and agent refunds are reachable from the first call.
            vm.startPrank(merchants[i]);
            escrow.depositBond(3e6);
            escrow.setRefundOperator(handler.agent(), 1e6, 2e6, uint64(block.timestamp + 30 days));
            vm.stopPrank();
        }
        supply = token.totalSupply();
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_escrowHoldsExactlyOpenOrdersPlusBonds() public view {
        uint256 open;
        uint256 n = handler.refCount();
        for (uint256 i; i < n; i++) {
            (address m, bytes32 id) = handler.refs(i);
            RefundEscrow.Order memory o = escrow.orderOf(m, id);
            if (o.state != RefundEscrow.State.Settled) open += o.amount - o.refunded;
        }
        (uint256 b0,) = escrow.bondOf(merchants[0]);
        (uint256 b1,) = escrow.bondOf(merchants[1]);
        assertEq(token.balanceOf(address(escrow)), open + b0 + b1);
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_advancedCostAccounting() public view {
        uint256 sumOrders;
        uint256 n = handler.refCount();
        for (uint256 i; i < n; i++) {
            (address m, bytes32 id) = handler.refs(i);
            RefundEscrow.Order memory o = escrow.orderOf(m, id);
            sumOrders += o.advancedCost;
            if (o.state == RefundEscrow.State.Settled) assertEq(o.advancedCost, 0, "settled order keeps cost");
            assertLe(o.advancedCost, o.amount - o.refunded, "cost above remaining");
        }
        uint256 perMerchant = escrow.advancedCost(merchants[0]) + escrow.advancedCost(merchants[1]);
        assertEq(perMerchant, sumOrders, "merchant sums");
        assertEq(escrow.totalAdvancedCost(), sumOrders, "total");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_lockedBondNeverExceedsBond() public view {
        uint256 lockedSum;
        uint256 n = handler.refCount();
        for (uint256 i; i < n; i++) {
            (address m, bytes32 id) = handler.refs(i);
            RefundEscrow.Order memory o = escrow.orderOf(m, id);
            if (o.state != RefundEscrow.State.Disputed) assertEq(o.lockedBond, 0, "lock outside dispute");
            lockedSum += o.lockedBond;
        }
        (uint256 t0, uint256 l0) = escrow.bondOf(merchants[0]);
        (uint256 t1, uint256 l1) = escrow.bondOf(merchants[1]);
        assertLe(l0, t0);
        assertLe(l1, t1);
        assertEq(l0 + l1, lockedSum, "locked sums");
    }

    /// No money is created or destroyed: only the actors in this test ever hold tokens.
    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 100
    function invariant_conservation() public view {
        uint256 held = token.balanceOf(address(escrow)) + token.balanceOf(address(pool))
            + token.balanceOf(buyer) + token.balanceOf(poolOwner) + token.balanceOf(merchants[0])
            + token.balanceOf(merchants[1]);
        assertEq(held, supply);
        assertEq(token.balanceOf(handler.agent()), 0, "agent never receives funds");
    }

    /// Shows which paths the fuzzer actually exercised (run with -vv).
    function afterInvariant() external view {
        console.log("advance", handler.hits("advance"), "dispute", handler.hits("dispute"));
        console.log("resolve", handler.hits("resolve"), "expire", handler.hits("expire"));
        console.log("release", handler.hits("release"), "agentRefund", handler.hits("agentRefund"));
    }
}
