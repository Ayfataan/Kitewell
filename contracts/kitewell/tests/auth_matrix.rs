use kitewell::{Kitewell, KitewellClient};
use soroban_sdk::testutils::EnvTestConfig;

use soroban_sdk::{
    testutils::{
        Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _, MockAuth,
        MockAuthInvoke,
    },
    vec, Address, Env, IntoVal, String, Symbol, Val, Vec,
};

struct Case<'a> {
    name: &'a str,
    signer: &'a Address,
    args: Vec<Val>,
    event_count: usize,
}

fn check(env: &Env, contract: &Address, wrong: &Address, case: Case<'_>) {
    let invoke = MockAuthInvoke {
        contract,
        fn_name: case.name,
        args: case.args.clone(),
        sub_invokes: &[],
    };
    let function = Symbol::new(env, case.name);
    env.mock_auths(&[]);
    assert!(
        env.try_invoke_contract::<(), soroban_sdk::Error>(contract, &function, case.args.clone())
            .is_err(),
        "{} accepted no signer",
        case.name
    );
    assert!(env.events().all().events().is_empty());
    env.mock_auths(&[MockAuth {
        address: wrong,
        invoke: &invoke,
    }]);
    assert!(
        env.try_invoke_contract::<(), soroban_sdk::Error>(contract, &function, case.args.clone())
            .is_err(),
        "{} accepted a wrong signer",
        case.name
    );
    assert!(env.events().all().events().is_empty());

    env.mock_auths(&[MockAuth {
        address: case.signer,
        invoke: &invoke,
    }]);
    env.invoke_contract::<()>(contract, &function, case.args.clone());
    assert_eq!(
        env.auths(),
        std::vec![(
            case.signer.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((contract.clone(), function, case.args)),
                sub_invocations: std::vec![],
            },
        )]
    );
    assert_eq!(
        env.events().all().events().len(),
        case.event_count,
        "{} events",
        case.name
    );
}

#[test]
fn every_mutator_requires_the_expected_signer_and_invocation() {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let contract = env.register(Kitewell, ());
    let client = KitewellClient::new(&env, &contract);
    let admin = Address::generate(&env);
    let next = Address::generate(&env);
    let wrong = Address::generate(&env);
    let builder = Address::generate(&env);
    let name = String::from_str(&env, "builder");
    let updated = String::from_str(&env, "renamed");

    let cases = [
        Case {
            name: "init",
            signer: &admin,
            args: vec![&env, admin.into_val(&env)],
            event_count: 1,
        },
        Case {
            name: "propose_admin",
            signer: &admin,
            args: vec![&env, admin.into_val(&env), next.into_val(&env)],
            event_count: 0,
        },
        Case {
            name: "accept_admin",
            signer: &next,
            args: vec![&env, next.into_val(&env)],
            event_count: 2,
        },
        Case {
            name: "set_paused",
            signer: &next,
            args: vec![&env, next.into_val(&env), true.into_val(&env)],
            event_count: 1,
        },
        Case {
            name: "set_paused",
            signer: &next,
            args: vec![&env, next.into_val(&env), false.into_val(&env)],
            event_count: 1,
        },
        Case {
            name: "register",
            signer: &builder,
            args: vec![&env, builder.into_val(&env), name.into_val(&env)],
            event_count: 1,
        },
        Case {
            name: "rename",
            signer: &builder,
            args: vec![&env, builder.into_val(&env), updated.into_val(&env)],
            event_count: 0,
        },
        Case {
            name: "unregister",
            signer: &builder,
            args: vec![&env, builder.into_val(&env)],
            event_count: 0,
        },
    ];
    for case in cases {
        check(&env, &contract, &wrong, case);
    }
    assert_eq!(client.get_admin(), Some(next));
    assert_eq!(client.builder_count(), 0);
}
