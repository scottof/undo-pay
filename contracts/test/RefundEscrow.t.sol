// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RefundEscrow} from "../src/RefundEscrow.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";
import {Signing} from "./Signing.sol";

/// @dev The pool is a plain address here: in these tests "advancing" means the pool calls `assignClaim`
///      and pays the merchant `cost` itself, which is what AdvancePool will do.
contract RefundEscrowTest is Test {
    MockUSD8 token;
    RefundEscrow escrow;

    address merchant = makeAddr("merchant");
    address quoteKeyAddr;
    uint256 quoteKey;
    address buyer;
    uint256 buyerKey;
    address owner = makeAddr("owner"); // the human behind a buyer agent; receives refunds
    address arbiter = makeAddr("arbiter");
    address pool = makeAddr("pool");
    address agent = makeAddr("agent");
    address relayer = makeAddr("relayer");
    address stranger = makeAddr("stranger");

    uint256 constant COVERAGE = 2_500; // 25%
    uint64 constant DISPUTE = 15 minutes;
    uint64 constant WINDOW = 10 minutes;
    uint256 constant PRICE = 1e6; // 1 tUSD8
    uint256 constant COST = 990_000; // 1% advance fee
    bytes32 constant ORDER = keccak256("order-1");

    function setUp() public {
        vm.warp(1_700_000_000);
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        (quoteKeyAddr, quoteKey) = makeAddrAndKey("quote-key");
        token = new MockUSD8();
        escrow = new RefundEscrow(IERC20(address(token)), pool, COVERAGE, DISPUTE);

        vm.prank(merchant);
        escrow.setQuoteSigner(quoteKeyAddr);

        token.mint(buyer, 100e6);
        token.mint(merchant, 100e6);
        token.mint(pool, 100e6);
        vm.prank(merchant);
        token.approve(address(escrow), type(uint256).max);
    }

    // ================================================================ helpers

    function _quote(bytes32 orderId) internal view returns (RefundEscrow.Quote memory q) {
        q = RefundEscrow.Quote({
            merchant: merchant,
            orderId: orderId,
            buyer: buyer,
            refundTo: owner,
            arbiter: arbiter,
            amount: PRICE,
            window: WINDOW,
            expiry: uint64(block.timestamp + 1 hours)
        });
    }

    function _signQuote(RefundEscrow.Quote memory q, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, escrow.quoteDigest(q));
        return abi.encodePacked(r, s, v);
    }

    function _auth(RefundEscrow.Quote memory q, bytes32 nonce) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        return Signing.signReceive(
            vm,
            buyerKey,
            token.DOMAIN_SEPARATOR(),
            Signing.Auth({
                from: q.buyer,
                to: address(escrow),
                value: q.amount,
                validAfter: 0,
                validBefore: block.timestamp + 1 hours,
                nonce: nonce
            })
        );
    }

    function _payGasless(RefundEscrow.Quote memory q) internal returns (bytes32 key) {
        bytes memory sig = _signQuote(q, quoteKey);
        (uint8 v, bytes32 r, bytes32 s) = _auth(q, escrow.quoteDigest(q));
        vm.prank(relayer);
        key = escrow.payWithAuthorization(q, sig, 0, block.timestamp + 1 hours, v, r, s);
    }

    function _paid() internal returns (bytes32) {
        return _payGasless(_quote(ORDER));
    }

    function _advance(bytes32 orderId, uint256 cost) internal {
        vm.startPrank(pool);
        escrow.assignClaim(merchant, orderId, cost);
        token.transfer(merchant, cost);
        vm.stopPrank();
    }

    function _bond(uint256 amount) internal {
        vm.prank(merchant);
        escrow.depositBond(amount);
    }

    function _state(bytes32 orderId) internal view returns (RefundEscrow.State) {
        return escrow.orderOf(merchant, orderId).state;
    }

    // ================================================================ paying

    function test_payWithAuthorization_escrowsFundsAndRecordsOrder() public {
        RefundEscrow.Quote memory q = _quote(ORDER);
        bytes32 key = _payGasless(q);

        assertEq(key, escrow.orderKey(merchant, ORDER));
        assertEq(token.balanceOf(address(escrow)), PRICE);
        assertEq(token.balanceOf(buyer), 100e6 - PRICE);
        RefundEscrow.Order memory o = escrow.orderOf(merchant, ORDER);
        assertEq(uint8(o.state), uint8(RefundEscrow.State.Paid));
        assertEq(o.buyer, buyer);
        assertEq(o.refundTo, owner);
        assertEq(o.arbiter, arbiter);
        assertEq(o.claimHolder, merchant);
        assertEq(o.amount, PRICE);
        assertEq(o.windowEnd, block.timestamp + WINDOW);
    }

    function test_pay_directPathRequiresBuyer() public {
        RefundEscrow.Quote memory q = _quote(ORDER);
        bytes memory sig = _signQuote(q, quoteKey);

        vm.prank(stranger);
        vm.expectRevert(RefundEscrow.NotBuyer.selector);
        escrow.pay(q, sig);

        vm.startPrank(buyer);
        token.approve(address(escrow), PRICE);
        escrow.pay(q, sig);
        vm.stopPrank();
        assertEq(token.balanceOf(address(escrow)), PRICE);
    }

    function test_pay_rejectsQuoteFromWrongKey() public {
        (, uint256 otherKey) = makeAddrAndKey("other");
        RefundEscrow.Quote memory q = _quote(ORDER);
        bytes memory sig = _signQuote(q, otherKey);
        (uint8 v, bytes32 r, bytes32 s) = _auth(q, escrow.quoteDigest(q));
        vm.expectRevert(RefundEscrow.InvalidQuote.selector);
        escrow.payWithAuthorization(q, sig, 0, block.timestamp + 1 hours, v, r, s);
    }

    function test_pay_rejectsQuoteAfterSignerRotation() public {
        RefundEscrow.Quote memory q = _quote(ORDER);
        bytes memory sig = _signQuote(q, quoteKey);
        vm.prank(merchant);
        escrow.setQuoteSigner(makeAddr("new-key"));
        (uint8 v, bytes32 r, bytes32 s) = _auth(q, escrow.quoteDigest(q));
        vm.expectRevert(RefundEscrow.InvalidQuote.selector);
        escrow.payWithAuthorization(q, sig, 0, block.timestamp + 1 hours, v, r, s);
    }

    function test_pay_rejectsTamperedTerms() public {
        RefundEscrow.Quote memory q = _quote(ORDER);
        bytes memory sig = _signQuote(q, quoteKey);
        q.arbiter = stranger; // a relayer swaps the arbiter
        vm.prank(buyer);
        vm.expectRevert(RefundEscrow.InvalidQuote.selector);
        escrow.pay(q, sig);
    }

    /// The buyer's EIP-3009 signature is bound to the quote digest: it can't be paired with another
    /// (validly signed) quote for the same order, e.g. one with a different refundTo.
    function test_pay_authCannotBePairedWithAnotherQuote() public {
        RefundEscrow.Quote memory q1 = _quote(ORDER);
        RefundEscrow.Quote memory q2 = _quote(ORDER);
        q2.refundTo = stranger;
        bytes memory sig2 = _signQuote(q2, quoteKey);
        (uint8 v, bytes32 r, bytes32 s) = _auth(q1, escrow.quoteDigest(q1));
        vm.expectRevert(); // MockUSD8 rejects: signature was over a different nonce
        escrow.payWithAuthorization(q2, sig2, 0, block.timestamp + 1 hours, v, r, s);
    }

    function test_pay_rejectsExpiredQuote() public {
        RefundEscrow.Quote memory q = _quote(ORDER);
        bytes memory sig = _signQuote(q, quoteKey);
        vm.warp(q.expiry + 1);
        vm.prank(buyer);
        vm.expectRevert(RefundEscrow.QuoteExpired.selector);
        escrow.pay(q, sig);
    }

    function test_pay_rejectsSecondPaymentOfSameOrder() public {
        bytes32 key = _paid();
        RefundEscrow.Quote memory q = _quote(ORDER);
        bytes memory sig = _signQuote(q, quoteKey);
        vm.startPrank(buyer);
        token.approve(address(escrow), PRICE);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.AlreadyPaid.selector, key));
        escrow.pay(q, sig);
        vm.stopPrank();
    }

    function test_pay_sameOrderIdDifferentMerchantsDoNotCollide() public {
        _paid();
        address merchant2 = makeAddr("merchant2");
        vm.prank(merchant2);
        escrow.setQuoteSigner(quoteKeyAddr);
        RefundEscrow.Quote memory q = _quote(ORDER);
        q.merchant = merchant2;
        _payGasless(q);
        assertEq(uint8(escrow.orderOf(merchant2, ORDER).state), uint8(RefundEscrow.State.Paid));
    }

    function test_pay_validatesInputs() public {
        RefundEscrow.Quote memory q = _quote(ORDER);
        q.amount = 0;
        vm.prank(buyer);
        vm.expectRevert(RefundEscrow.ZeroAmount.selector);
        escrow.pay(q, "");

        q = _quote(ORDER);
        q.window = 0;
        vm.prank(buyer);
        vm.expectRevert(RefundEscrow.BadWindow.selector);
        escrow.pay(q, "");

        q = _quote(ORDER);
        q.window = 31 days;
        vm.prank(buyer);
        vm.expectRevert(RefundEscrow.BadWindow.selector);
        escrow.pay(q, "");

        q = _quote(ORDER);
        q.arbiter = address(0);
        vm.prank(buyer);
        vm.expectRevert(RefundEscrow.ZeroAddress.selector);
        escrow.pay(q, "");
    }

    function test_pay_rejectsMerchantWithoutQuoteSigner() public {
        RefundEscrow.Quote memory q = _quote(ORDER);
        q.merchant = makeAddr("no-signer");
        bytes memory sig = _signQuote(q, quoteKey);
        vm.prank(buyer);
        vm.expectRevert(RefundEscrow.InvalidQuote.selector);
        escrow.pay(q, sig);
    }

    // ================================================================ refunds (not advanced)

    function test_refund_partialThenFull() public {
        _paid();
        vm.prank(merchant);
        escrow.refund(merchant, ORDER, 400_000);
        assertEq(token.balanceOf(owner), 400_000);
        assertEq(uint8(_state(ORDER)), uint8(RefundEscrow.State.Paid));

        vm.prank(merchant);
        escrow.refund(merchant, ORDER, 600_000);
        assertEq(token.balanceOf(owner), PRICE);
        assertEq(uint8(_state(ORDER)), uint8(RefundEscrow.State.Settled));
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function test_refund_rejectsMoreThanRemaining() public {
        _paid();
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.RefundTooLarge.selector, PRICE));
        escrow.refund(merchant, ORDER, PRICE + 1);
    }

    function test_refund_rejectsStranger() public {
        _paid();
        vm.prank(stranger);
        vm.expectRevert(RefundEscrow.NotRefunder.selector);
        escrow.refund(merchant, ORDER, 1);
    }

    function test_refund_unknownAndSettledOrders() public {
        bytes32 key = escrow.orderKey(merchant, ORDER);
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.UnknownOrder.selector, key));
        escrow.refund(merchant, ORDER, 1);

        _paid();
        vm.prank(merchant);
        escrow.refund(merchant, ORDER, PRICE);
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WrongState.selector, RefundEscrow.State.Settled));
        escrow.refund(merchant, ORDER, 1);
    }

    // ================================================================ refund operator (16A)

    function _setAgent(uint128 perRefund, uint128 daily, uint64 validFor) internal {
        vm.prank(merchant);
        escrow.setRefundOperator(agent, perRefund, daily, uint64(block.timestamp) + validFor);
    }

    function test_operator_refundsWithinCapsToRefundToOnly() public {
        _paid();
        _setAgent(500_000, 800_000, 1 days);
        vm.prank(agent);
        escrow.refund(merchant, ORDER, 500_000);
        assertEq(token.balanceOf(owner), 500_000);
        assertEq(token.balanceOf(agent), 0);
    }

    function test_operator_perRefundCap() public {
        _paid();
        _setAgent(500_000, 800_000, 1 days);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.OperatorCapExceeded.selector, 500_000));
        escrow.refund(merchant, ORDER, 500_001);
    }

    function test_operator_dailyCapResetsNextDay() public {
        _payGasless(_quote(ORDER));
        _payGasless(_quote(keccak256("order-2")));
        _setAgent(500_000, 800_000, 3 days);

        vm.startPrank(agent);
        escrow.refund(merchant, ORDER, 500_000);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.DailyRefundCapExceeded.selector, 300_000));
        escrow.refund(merchant, keccak256("order-2"), 500_000);
        escrow.refund(merchant, keccak256("order-2"), 300_000);
        vm.stopPrank();

        vm.warp(block.timestamp + 1 days);
        vm.prank(agent);
        escrow.refund(merchant, keccak256("order-2"), 500_000);
        assertEq(token.balanceOf(owner), 1_300_000);
    }

    function test_operator_expiresAndRevokes() public {
        _paid();
        _setAgent(500_000, 800_000, 1 hours);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(agent);
        vm.expectRevert(RefundEscrow.OperatorExpired.selector);
        escrow.refund(merchant, ORDER, 1);

        _setAgent(500_000, 800_000, 1 hours);
        vm.prank(merchant);
        escrow.revokeRefundOperator(agent);
        vm.prank(agent);
        vm.expectRevert(RefundEscrow.NotRefunder.selector);
        escrow.refund(merchant, ORDER, 1);
    }

    function test_operator_rejectsBadConfig() public {
        vm.startPrank(merchant);
        vm.expectRevert(RefundEscrow.BadConfig.selector);
        escrow.setRefundOperator(agent, 0, 1, uint64(block.timestamp + 1));
        vm.expectRevert(RefundEscrow.BadConfig.selector);
        escrow.setRefundOperator(agent, 2, 1, uint64(block.timestamp + 1));
        vm.expectRevert(RefundEscrow.BadConfig.selector);
        escrow.setRefundOperator(agent, 1, 1, uint64(block.timestamp));
        vm.stopPrank();
    }

    // ================================================================ disputes

    function test_dispute_byBuyerOrRefundToInsideWindowOnly() public {
        _paid();
        vm.prank(stranger);
        vm.expectRevert(RefundEscrow.NotBuyer.selector);
        escrow.dispute(merchant, ORDER);

        vm.prank(owner);
        escrow.dispute(merchant, ORDER);
        assertEq(uint8(_state(ORDER)), uint8(RefundEscrow.State.Disputed));
        assertEq(escrow.orderOf(merchant, ORDER).disputeDeadline, block.timestamp + DISPUTE);

        bytes32 o2 = keccak256("order-2");
        _payGasless(_quote(o2));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WindowClosed.selector, uint64(block.timestamp)));
        escrow.dispute(merchant, o2);
    }

    function test_resolve_splitsAndOnlyArbiter() public {
        _paid();
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);

        vm.prank(merchant);
        vm.expectRevert(RefundEscrow.NotArbiter.selector);
        escrow.resolve(merchant, ORDER, 5_000);

        vm.prank(arbiter);
        escrow.resolve(merchant, ORDER, 5_000);
        assertEq(token.balanceOf(owner), PRICE / 2);
        assertEq(token.balanceOf(merchant), 100e6 + PRICE / 2);
        assertEq(uint8(_state(ORDER)), uint8(RefundEscrow.State.Settled));
    }

    function test_resolve_zeroAndFull() public {
        _paid();
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);
        vm.prank(arbiter);
        escrow.resolve(merchant, ORDER, 0);
        assertEq(token.balanceOf(merchant), 100e6 + PRICE);

        bytes32 o2 = keccak256("order-2");
        _payGasless(_quote(o2));
        vm.prank(buyer);
        escrow.dispute(merchant, o2);
        vm.prank(arbiter);
        escrow.resolve(merchant, o2, 10_000);
        assertEq(token.balanceOf(owner), PRICE);
    }

    function test_resolve_rejectsWhenNotDisputed() public {
        _paid();
        vm.prank(arbiter);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WrongState.selector, RefundEscrow.State.Paid));
        escrow.resolve(merchant, ORDER, 0);
    }

    function test_expireDispute_fullRefundAfterDeadline() public {
        _paid();
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);
        uint64 deadline = escrow.orderOf(merchant, ORDER).disputeDeadline;

        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.DisputeOpen.selector, deadline));
        escrow.expireDispute(merchant, ORDER);

        vm.warp(deadline);
        vm.prank(stranger);
        escrow.expireDispute(merchant, ORDER);
        assertEq(token.balanceOf(owner), PRICE);
        assertEq(uint8(_state(ORDER)), uint8(RefundEscrow.State.Settled));
    }

    function test_merchantCanStillRefundDuringDispute() public {
        _paid();
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);
        vm.prank(merchant);
        escrow.refund(merchant, ORDER, PRICE);
        assertEq(token.balanceOf(owner), PRICE);
    }

    // ================================================================ release

    function test_release_afterWindowToMerchant() public {
        _paid();
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WindowOpen.selector, uint64(block.timestamp + WINDOW)));
        escrow.release(merchant, ORDER);

        vm.warp(block.timestamp + WINDOW);
        vm.prank(stranger);
        escrow.release(merchant, ORDER);
        assertEq(token.balanceOf(merchant), 100e6 + PRICE);
        assertEq(uint8(_state(ORDER)), uint8(RefundEscrow.State.Settled));

        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WrongState.selector, RefundEscrow.State.Settled));
        escrow.release(merchant, ORDER);
    }

    function test_release_paysOnlyRemainderAfterPartialRefund() public {
        _paid();
        vm.prank(merchant);
        escrow.refund(merchant, ORDER, 300_000);
        vm.warp(block.timestamp + WINDOW);
        escrow.release(merchant, ORDER);
        assertEq(token.balanceOf(merchant), 100e6 + 700_000);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function test_release_blockedWhileDisputed() public {
        _paid();
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);
        vm.warp(block.timestamp + WINDOW);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WrongState.selector, RefundEscrow.State.Disputed));
        escrow.release(merchant, ORDER);
    }

    // ================================================================ advances & bond

    function test_assignClaim_onlyPoolCoveredOnceInWindow() public {
        _paid();
        vm.prank(stranger);
        vm.expectRevert(RefundEscrow.NotPool.selector);
        escrow.assignClaim(merchant, ORDER, COST);

        // 25% of 0.99 = 247_500 needed
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.InsufficientFreeBond.selector, 0, 247_500));
        escrow.assignClaim(merchant, ORDER, COST);

        _bond(247_500);
        vm.prank(pool);
        vm.expectRevert(RefundEscrow.CostTooHigh.selector);
        escrow.assignClaim(merchant, ORDER, PRICE + 1);

        _advance(ORDER, COST);
        assertEq(escrow.orderOf(merchant, ORDER).claimHolder, pool);
        assertEq(escrow.advancedCost(merchant), COST);

        vm.prank(pool);
        vm.expectRevert(RefundEscrow.AlreadyAdvanced.selector);
        escrow.assignClaim(merchant, ORDER, COST);
    }

    function test_assignClaim_rejectedAfterWindowOrWhenDisputed() public {
        _bond(1e6);
        _paid();
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WrongState.selector, RefundEscrow.State.Disputed));
        escrow.assignClaim(merchant, ORDER, COST);

        bytes32 o2 = keccak256("order-2");
        _payGasless(_quote(o2));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.WindowClosed.selector, uint64(block.timestamp)));
        escrow.assignClaim(merchant, o2, COST);
    }

    function test_advancedRelease_paysPool() public {
        _bond(247_500);
        _paid();
        _advance(ORDER, COST);
        vm.warp(block.timestamp + WINDOW);
        escrow.release(merchant, ORDER);
        assertEq(token.balanceOf(pool), 100e6 - COST + PRICE);
        assertEq(escrow.advancedCost(merchant), 0);
        assertEq(escrow.requiredBond(merchant), 0);
    }

    function test_advancedMerchantRefund_slashesBondToPool() public {
        _bond(1e6);
        _paid();
        _advance(ORDER, COST);

        vm.prank(merchant);
        escrow.refund(merchant, ORDER, 400_000);
        // cost share = 0.99 * 0.4 = 396_000
        (uint256 total,) = escrow.bondOf(merchant);
        assertEq(total, 1e6 - 396_000);
        assertEq(token.balanceOf(pool), 100e6 - COST + 396_000);
        assertEq(escrow.advancedCost(merchant), COST - 396_000);
        assertEq(token.balanceOf(owner), 400_000);
    }

    function test_advancedMerchantRefund_revertsWithoutBond() public {
        _bond(247_500);
        _paid();
        _advance(ORDER, COST);
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.InsufficientFreeBond.selector, 247_500, COST));
        escrow.refund(merchant, ORDER, PRICE);
    }

    /// 17A: a buyer's dispute is never blocked, even when the bond can't cover the advance.
    function test_advancedDispute_neverBlockedShortfallIsPoolLoss() public {
        _bond(247_500);
        _paid();
        _advance(ORDER, COST);

        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);
        assertEq(escrow.orderOf(merchant, ORDER).lockedBond, 247_500);

        vm.warp(block.timestamp + DISPUTE);
        escrow.expireDispute(merchant, ORDER);

        assertEq(token.balanceOf(owner), PRICE); // buyer made whole
        (uint256 total, uint256 locked) = escrow.bondOf(merchant);
        assertEq(total, 0);
        assertEq(locked, 0);
        assertEq(token.balanceOf(pool), 100e6 - COST + 247_500); // pool loss = cost - bond
        assertEq(escrow.advancedCost(merchant), 0);
    }

    function test_advancedResolvePartial_unlocksRestAndPaysPool() public {
        _bond(1e6);
        _paid();
        _advance(ORDER, COST);
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER);
        assertEq(escrow.freeBond(merchant), 1e6 - COST);

        vm.prank(arbiter);
        escrow.resolve(merchant, ORDER, 2_500); // refund 25%
        assertEq(token.balanceOf(owner), 250_000);
        // pool: slashed 0.99*0.25 = 247_500, released 750_000
        assertEq(token.balanceOf(pool), 100e6 - COST + 247_500 + 750_000);
        (uint256 total, uint256 locked) = escrow.bondOf(merchant);
        assertEq(total, 1e6 - 247_500);
        assertEq(locked, 0);
        assertEq(token.balanceOf(address(escrow)), total);
    }

    function test_withdrawBond_keepsCoverage() public {
        _bond(1e6);
        _paid();
        _advance(ORDER, COST);
        // must keep 247_500
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.InsufficientFreeBond.selector, 1e6, 1e6 + 247_500));
        escrow.withdrawBond(1e6);

        vm.prank(merchant);
        escrow.withdrawBond(1e6 - 247_500);
        assertEq(escrow.freeBond(merchant), 247_500);
    }

    function test_withdrawBond_cannotTouchLocked() public {
        _bond(1e6);
        _paid();
        _advance(ORDER, COST);
        vm.prank(buyer);
        escrow.dispute(merchant, ORDER); // locks 990_000
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.InsufficientFreeBond.selector, 10_000, 10_000 + 247_500));
        escrow.withdrawBond(10_000);
    }

    // ================================================================ wash trades (merchant pays itself)

    /// The merchant controls the buyer wallet, pays, takes the advance, then refunds itself.
    /// Its net must be <= 0 and the pool's net >= 0 on the merchant-initiated path.
    function test_washTrade_merchantRefundPath_netZero() public {
        _bond(1e6);
        buyer = merchant; // merchant is its own buyer (approve path)
        RefundEscrow.Quote memory q = _quote(ORDER);
        q.refundTo = merchant;
        bytes memory sig = _signQuote(q, quoteKey);
        uint256 merchantStart = token.balanceOf(merchant);
        uint256 poolStart = token.balanceOf(pool);

        vm.prank(merchant);
        escrow.pay(q, sig);
        _advance(ORDER, COST);
        vm.prank(merchant);
        escrow.refund(merchant, ORDER, PRICE);

        (uint256 bondLeft,) = escrow.bondOf(merchant);
        assertLe(token.balanceOf(merchant) + bondLeft, merchantStart + 1e6); // merchant net <= 0 (incl. bond)
        assertGe(token.balanceOf(pool), poolStart);
    }

    function test_washTrade_expiredDisputePath_poolLossBoundedByBond() public {
        _bond(247_500); // minimum coverage
        buyer = merchant;
        RefundEscrow.Quote memory q = _quote(ORDER);
        q.refundTo = merchant;
        bytes memory sig = _signQuote(q, quoteKey);
        uint256 poolStart = token.balanceOf(pool);

        vm.prank(merchant);
        escrow.pay(q, sig);
        _advance(ORDER, COST);
        vm.prank(merchant);
        escrow.dispute(merchant, ORDER);
        vm.warp(block.timestamp + DISPUTE);
        escrow.expireDispute(merchant, ORDER);

        // documented max loss for this order: cost * (1 - coverage)
        uint256 loss = poolStart - token.balanceOf(pool);
        assertEq(loss, COST - 247_500);
        assertLe(loss, COST * (10_000 - COVERAGE) / 10_000);
    }

    function test_washTrade_resolveFullPath_sameBound() public {
        _bond(247_500);
        buyer = merchant;
        RefundEscrow.Quote memory q = _quote(ORDER);
        q.refundTo = merchant;
        bytes memory sig = _signQuote(q, quoteKey);
        uint256 poolStart = token.balanceOf(pool);

        vm.prank(merchant);
        escrow.pay(q, sig);
        _advance(ORDER, COST);
        vm.prank(merchant);
        escrow.dispute(merchant, ORDER);
        vm.prank(arbiter);
        escrow.resolve(merchant, ORDER, 10_000);

        assertLe(poolStart - token.balanceOf(pool), COST * (10_000 - COVERAGE) / 10_000);
    }

    // ================================================================ constructor

    function test_constructor_rejectsBadConfig() public {
        vm.expectRevert(RefundEscrow.ZeroAddress.selector);
        new RefundEscrow(IERC20(address(0)), pool, COVERAGE, DISPUTE);
        vm.expectRevert(RefundEscrow.BadConfig.selector);
        new RefundEscrow(IERC20(address(token)), pool, 10_001, DISPUTE);
        vm.expectRevert(RefundEscrow.BadConfig.selector);
        new RefundEscrow(IERC20(address(token)), pool, COVERAGE, 0);
    }
}
