// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RefundEscrow} from "../src/RefundEscrow.sol";
import {AdvancePool} from "../src/AdvancePool.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice Deploys AdvancePool + RefundEscrow. Each needs the other's address, so the pool is deployed first
///         with the escrow's precomputed CREATE address, then the escrow; the script aborts if they don't match.
///
///   Env (all optional):
///     COVERAGE_BPS    escrow bond coverage, immutable          (default 2500 = 25%)
///     DISPUTE_PERIOD  seconds an arbiter has, immutable          (default 900 = 15 min, for the testnet demo)
///     FEE_BPS         pool advance fee                           (default 100 = 1%)
///     POOL_OWNER      owner of the pool                          (default: deployer)
///     ARBITER         arbiter to approve in the pool             (default: deployer)
///
///   make deploy-undo-local                        # anvil (deploys MockUSD8 too)
///   make deploy-undo-aevum ACCOUNT=aevum-deployer # real tUSD8 on Aevum testnet
contract DeployUndo is Script {
    address constant AEVUM_TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    uint256 constant ANVIL_CHAIN = 31337;

    function run() external returns (AdvancePool pool, RefundEscrow escrow, address token) {
        uint256 coverage = vm.envOr("COVERAGE_BPS", uint256(2_500));
        uint64 disputePeriod = uint64(vm.envOr("DISPUTE_PERIOD", uint256(15 minutes)));
        uint256 fee = vm.envOr("FEE_BPS", uint256(100));

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        address poolOwner = vm.envOr("POOL_OWNER", deployer);
        address arbiter = vm.envOr("ARBITER", deployer);

        if (AEVUM_TUSD8.code.length > 0) {
            token = AEVUM_TUSD8;
        } else {
            require(block.chainid == ANVIL_CHAIN, "tUSD8 not found on this chain. Check the RPC (Aevum testnet is 44005).");
            MockUSD8 mock = new MockUSD8();
            mock.mint(deployer, 1_000e6);
            token = address(mock);
        }

        uint64 nonce = vm.getNonce(deployer);
        address predictedEscrow = vm.computeCreateAddress(deployer, nonce + 1);
        // The pool owner must be the deployer to approve the arbiter below; hand over afterwards if needed.
        pool = new AdvancePool(IERC20(token), RefundEscrow(predictedEscrow), deployer, fee);
        escrow = new RefundEscrow(IERC20(token), address(pool), coverage, disputePeriod);
        require(address(escrow) == predictedEscrow, "escrow address prediction failed: nothing else may deploy in between");
        require(address(pool.escrow()) == address(escrow), "pool/escrow mismatch");

        pool.setArbiter(arbiter, true);
        if (poolOwner != deployer) pool.transferOwnership(poolOwner);
        vm.stopBroadcast();

        console.log("chainId       ", block.chainid);
        console.log("token         ", token);
        console.log("AdvancePool   ", address(pool));
        console.log("RefundEscrow  ", address(escrow));
        console.log("pool owner    ", poolOwner);
        console.log("arbiter       ", arbiter);
        console.log("coverage bps  ", coverage);
        console.log("dispute (s)   ", disputePeriod);
        console.log("fee bps       ", fee);
    }
}
