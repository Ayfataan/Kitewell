use kitewell::{Kitewell, KitewellClient};
use soroban_sdk::testutils::EnvTestConfig;

use soroban_sdk::{testutils::Address as _, Address, Env, String};

#[test]
fn registry_operations_stay_in_budget_as_index_grows() {
    // Soroban SDK 28 CPU estimates on the native contract harness, rounded
    // up with about 15% headroom. Each row is (length, register, list, unregister).
    let budgets = [
        (1, 131_000, 37_000, 102_000),
        (10, 185_000, 67_000, 149_000),
        (25, 264_000, 116_000, 225_000),
        (50, 384_000, 196_000, 344_000),
    ];
    for (length, register_limit, list_limit, unregister_limit) in budgets {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract = env.register(Kitewell, (admin,));
        let client = KitewellClient::new(&env, &contract);
        let name = String::from_str(&env, "builder");
        let addresses: Vec<_> = (0..length).map(|_| Address::generate(&env)).collect();
        for address in &addresses {
            client.register(address, &name);
        }
        let new = Address::generate(&env);

        client.register(&new, &name);
        let register = env.cost_estimate().budget().cpu_instruction_cost();
        client.list_builders(&0, &50);
        let list = env.cost_estimate().budget().cpu_instruction_cost();
        client.unregister(&new);
        let unregister = env.cost_estimate().budget().cpu_instruction_cost();

        println!("length {length}: register {register}, list {list}, unregister {unregister}");
        for (name, measured, limit) in [
            ("register", register, register_limit),
            ("list_builders", list, list_limit),
            ("unregister", unregister, unregister_limit),
        ] {
            assert!(
                measured > 0 && measured <= limit,
                "{name} at length {length}: {measured} exceeds {limit}"
            );
        }
    }
}
