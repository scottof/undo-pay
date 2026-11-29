// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RefundEscrow} from "../../src/RefundEscrow.sol";
import {Signing} from "../Signing.sol";

interface ITUSD8 is IERC20 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// @notice RefundEscrow against the REAL tUSD8 on a local fork of Aevum testnet (no funds needed).
///         Run with: make test-fork
contract RefundEscrowForkTest is Test {
    ITUSD8 constant TUSD8 = ITUSD8(0x456569838f1d43009A91ebA4263147Afd7233483);

    RefundEscrow escrow;
    address merchant = makeAddr("merchant");
    address owner = makeAddr("owner");
    address arbiter = makeAddr("arbiter");
    address buyer;
    uint256 buyerKey;
    uint256 signerKey;

    function setUp() public {
        address signer;
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        (signer, signerKey) = makeAddrAndKey("quote-key");
        escrow = new RefundEscrow(TUSD8, makeAddr("pool"), 2_500, 15 minutes);
        vm.prank(merchant);
        escrow.setQuoteSigner(signer);
    }

    function _quote() internal view returns (RefundEscrow.Quote memory) {
        return RefundEscrow.Quote({
            merchant: merchant,
            orderId: keccak256("fork-order"),
            buyer: buyer,
            refundTo: owner,
            arbiter: arbiter,
            amount: 500_000,
            window: 10 minutes,
            expiry: uint64(block.timestamp + 1 hours)
        });
    }

    function _pay(RefundEscrow.Quote memory q) internal {
        bytes32 digest = escrow.quoteDigest(q);
        (uint8 qv, bytes32 qr, bytes32 qs) = vm.sign(signerKey, digest);
        Signing.Auth memory a = Signing.Auth({
            from: buyer,
            to: address(escrow),
            value: q.amount,
            validAfter: 0,
            validBefore: block.timestamp + 1 hours,
            nonce: digest
        });
        (uint8 v, bytes32 r, bytes32 s) = Signing.signReceive(vm, buyerKey, TUSD8.DOMAIN_SEPARATOR(), a);
        vm.prank(makeAddr("relayer"));
        escrow.payWithAuthorization(q, abi.encodePacked(qr, qs, qv), 0, a.validBefore, v, r, s);
    }

    function test_realTusd8_gaslessPayRefundRelease() public {
        assertEq(block.chainid, 44005, "run with --fork-url aevum");
        deal(address(TUSD8), buyer, 10e6);
        RefundEscrow.Quote memory q = _quote();

        _pay(q);
        assertEq(TUSD8.balanceOf(address(escrow)), 500_000);

        vm.prank(merchant);
        escrow.refund(merchant, q.orderId, 200_000);
        assertEq(TUSD8.balanceOf(owner), 200_000);

        vm.warp(block.timestamp + 10 minutes);
        escrow.release(merchant, q.orderId);
        assertEq(TUSD8.balanceOf(merchant), 300_000);
        assertEq(TUSD8.balanceOf(address(escrow)), 0);
    }
}
