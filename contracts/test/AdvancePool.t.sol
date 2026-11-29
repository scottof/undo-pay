// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {RefundEscrow} from "../src/RefundEscrow.sol";
import {AdvancePool} from "../src/AdvancePool.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice Wires up the pair the way the deploy script does: the pool is deployed first with the escrow's
///         precomputed address, then the escrow with the pool's address.
abstract contract PairFixture is Test {
    MockUSD8 token;
    RefundEscrow escrow;
    AdvancePool pool;

    address poolOwner = makeAddr("poolOwner");
    address merchant = makeAddr("merchant");
    address arbiter = makeAddr("arbiter");
    address owner = makeAddr("owner");
    address buyer;
    uint256 buyerKey;
    uint256 quoteKey;

    uint256 constant COVERAGE = 2_500;
    uint64 constant DISPUTE = 15 minutes;
    uint64 constant WINDOW = 10 minutes;
    uint256 constant FEE = 100; // 1%
    uint256 constant PRICE = 500_000; // 0.5 tUSD8, as on testnet

    function _deployPair() internal {
        vm.warp(1_700_000_000);
        token = new MockUSD8();
        address predictedEscrow = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        pool = new AdvancePool(IERC20(address(token)), RefundEscrow(predictedEscrow), poolOwner, FEE);
        escrow = new RefundEscrow(IERC20(address(token)), address(pool), COVERAGE, DISPUTE);
        assertEq(address(escrow), predictedEscrow, "escrow address prediction");

        address quoteSigner;
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        (quoteSigner, quoteKey) = makeAddrAndKey("quote-key");
        vm.prank(merchant);
        escrow.setQuoteSigner(quoteSigner);

        token.mint(buyer, 100e6);
        token.mint(merchant, 100e6);
        token.mint(poolOwner, 100e6);
        vm.prank(merchant);
        token.approve(address(escrow), type(uint256).max);
        vm.startPrank(poolOwner);
        token.approve(address(pool), type(uint256).max);
        pool.fund(10e6);
        pool.setArbiter(arbiter, true);
        pool.setMerchantCap(merchant, 5e6);
        vm.stopPrank();
    }

    function _quote(bytes32 orderId) internal view returns (RefundEscrow.Quote memory) {
        return RefundEscrow.Quote({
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

    function _pay(RefundEscrow.Quote memory q) internal {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(quoteKey, escrow.quoteDigest(q));
        vm.startPrank(q.buyer);
        token.approve(address(escrow), q.amount);
        escrow.pay(q, abi.encodePacked(r, s, v));
        vm.stopPrank();
    }

    function _bond(uint256 amount) internal {
        vm.prank(merchant);
        escrow.depositBond(amount);
    }
}

contract AdvancePoolTest is PairFixture {
    bytes32 constant ORDER = keccak256("order-1");
    uint256 constant COST = 495_000; // 0.5 * 0.99

    function setUp() public {
        _deployPair();
    }

    function test_advance_paysMerchantNowAndPoolGetsReleaseLater() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        uint256 merchantBefore = token.balanceOf(merchant);

        vm.prank(merchant);
        uint256 cost = pool.advance(ORDER);
        assertEq(cost, COST);
        assertEq(token.balanceOf(merchant), merchantBefore + COST);
        assertEq(pool.totalAssets(), 10e6); // 10 - 0.495 idle + 0.495 outstanding

        vm.warp(block.timestamp + WINDOW);
        escrow.release(merchant, ORDER);
        assertEq(token.balanceOf(address(pool)), 10e6 - COST + PRICE); // earned the 1% fee
        assertEq(pool.totalAssets(), 10e6 + PRICE - COST);
    }

    function test_advance_requiresAllowlist() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        vm.prank(poolOwner);
        pool.setMerchantCap(merchant, 0);
        vm.prank(merchant);
        vm.expectRevert(AdvancePool.NotAllowlisted.selector);
        pool.advance(ORDER);
    }

    function test_advance_requiresApprovedArbiter() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        vm.prank(poolOwner);
        pool.setArbiter(arbiter, false);
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(AdvancePool.ArbiterNotApproved.selector, arbiter));
        pool.advance(ORDER);
    }

    function test_advance_respectsCap() public {
        _bond(5e6);
        vm.prank(poolOwner);
        pool.setMerchantCap(merchant, 600_000);
        _pay(_quote(ORDER));
        _pay(_quote(keccak256("order-2")));
        vm.prank(merchant);
        pool.advance(ORDER);
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(AdvancePool.CapExceeded.selector, 600_000, 2 * COST));
        pool.advance(keccak256("order-2"));
    }

    function test_advance_requiresLiquidity() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        vm.prank(poolOwner);
        pool.withdraw(poolOwner, 10e6);
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(AdvancePool.InsufficientLiquidity.selector, 0, COST));
        pool.advance(ORDER);
    }

    function test_advance_escrowEnforcesBondCoverage() public {
        _pay(_quote(ORDER)); // no bond
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(RefundEscrow.InsufficientFreeBond.selector, 0, 123_750));
        pool.advance(ORDER);
    }

    function test_advance_onlyOrderMerchantAndOnlyOnce() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        address otherMerchant = makeAddr("other");
        vm.prank(poolOwner);
        pool.setMerchantCap(otherMerchant, 5e6);
        vm.prank(otherMerchant); // not this order's merchant: its key points to an unknown order
        vm.expectRevert();
        pool.advance(ORDER);

        vm.prank(merchant);
        pool.advance(ORDER);
        vm.prank(merchant);
        vm.expectRevert(RefundEscrow.AlreadyAdvanced.selector);
        pool.advance(ORDER);
    }

    function test_advance_usesRemainingAfterPartialRefund() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        vm.prank(merchant);
        escrow.refund(merchant, ORDER, 100_000);
        vm.prank(merchant);
        assertEq(pool.advance(ORDER), 396_000); // 0.4 * 0.99
    }

    function test_pause_stopsAdvancesButNotReleases() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        vm.prank(merchant);
        pool.advance(ORDER);
        _pay(_quote(keccak256("order-2")));

        vm.prank(poolOwner);
        pool.pause();
        vm.prank(merchant);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pool.advance(keccak256("order-2"));

        vm.warp(block.timestamp + WINDOW);
        escrow.release(merchant, ORDER); // still pays the pool
        assertEq(token.balanceOf(address(pool)), 10e6 - COST + PRICE);
    }

    function test_refundOnAdvancedOrder_poolMadeWholeFromBond() public {
        _bond(1e6);
        _pay(_quote(ORDER));
        vm.prank(merchant);
        pool.advance(ORDER);

        vm.prank(merchant);
        escrow.refund(merchant, ORDER, PRICE);
        assertEq(token.balanceOf(address(pool)), 10e6); // got its cost back
        assertEq(token.balanceOf(owner), PRICE);
        assertEq(escrow.totalAdvancedCost(), 0);
    }

    function test_owner_onlyAndFeeBounds() public {
        vm.startPrank(merchant);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, merchant));
        pool.setFee(50);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, merchant));
        pool.withdraw(merchant, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, merchant));
        pool.pause();
        vm.stopPrank();

        vm.prank(poolOwner);
        vm.expectRevert(AdvancePool.FeeTooHigh.selector);
        pool.setFee(1_001);
    }
}
