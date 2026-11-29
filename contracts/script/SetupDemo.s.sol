// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AdvancePool} from "../src/AdvancePool.sol";

/// @notice One-time setup for the evidence run, signed by the pool owner (one password prompt):
///         gas for the demo wallets, tUSD8 for the buyer and merchant, pool liquidity, the merchant's
///         early-payout limit and the demo arbiter.
///
///   make demo-setup ACCOUNT=aevum-deployer DEMO_MERCHANT=0x… DEMO_BUYER=0x… DEMO_AGENT=0x… DEMO_ARBITER=0x… DEMO_RELAYER=0x…
///
///   Optional: POOL (default: our Aevum deployment), GAS_EACH (wei, default 0.02 tQDAY),
///   BUYER_TUSD8 / MERCHANT_TUSD8 / POOL_TUSD8 / MERCHANT_CAP (6 decimals).
contract SetupDemo is Script {
    address constant AEVUM_POOL = 0x212eaf9955E8d816B6D31964e88BFC38AE27ce62;

    function run() external {
        AdvancePool pool = AdvancePool(vm.envOr("POOL", AEVUM_POOL));
        IERC20 token = pool.token();
        address merchant = vm.envAddress("DEMO_MERCHANT");
        address buyer = vm.envAddress("DEMO_BUYER");
        address agent = vm.envAddress("DEMO_AGENT");
        address arbiter = vm.envAddress("DEMO_ARBITER");
        address relayer = vm.envAddress("DEMO_RELAYER");
        uint256 gasEach = vm.envOr("GAS_EACH", uint256(0.02 ether));
        uint256 buyerAmount = vm.envOr("BUYER_TUSD8", uint256(1_200_000));
        uint256 merchantAmount = vm.envOr("MERCHANT_TUSD8", uint256(1_000_000));
        uint256 poolAmount = vm.envOr("POOL_TUSD8", uint256(1_500_000));
        uint256 cap = vm.envOr("MERCHANT_CAP", uint256(1_000_000));

        vm.startBroadcast();
        (, address owner,) = vm.readCallers();
        require(pool.owner() == owner, "Run this with the pool owner's wallet.");

        address[5] memory needGas = [merchant, buyer, agent, arbiter, relayer];
        for (uint256 i; i < needGas.length; i++) {
            (bool ok,) = payable(needGas[i]).call{value: gasEach}("");
            require(ok, "gas transfer failed");
        }
        require(token.transfer(buyer, buyerAmount), "buyer transfer failed");
        require(token.transfer(merchant, merchantAmount), "merchant transfer failed");
        require(token.approve(address(pool), poolAmount), "approve failed");
        pool.fund(poolAmount);
        pool.setMerchantCap(merchant, cap);
        pool.setArbiter(arbiter, true);
        vm.stopBroadcast();

        console.log("pool          ", address(pool));
        console.log("pool assets   ", pool.totalAssets());
        console.log("merchant cap  ", pool.capOf(merchant));
        console.log("arbiter ok    ", pool.approvedArbiter(arbiter));
    }
}
