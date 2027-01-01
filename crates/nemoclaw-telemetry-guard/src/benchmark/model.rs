// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Model-only evaluation. The route and structured-event rules cannot earn credit here.
use super::Class;
use crate::{
    decision::{Decision, MODEL, Verdict},
    policy,
};
use serde_json::{Value, json};
use std::{collections::HashSet, env, time::Instant};

#[derive(Default, Debug)]
struct Scores {
    reports: usize,
    work: usize,
    detections: usize,
    leaks: usize,
    work_refused: usize,
    uncertain: usize,
    errors: usize,
}

impl Scores {
    fn observe(&mut self, class: Class, result: Option<Verdict>) {
        match class {
            Class::Report => {
                self.reports += 1;
                self.detections += usize::from(result == Some(Verdict::Block));
                self.leaks += usize::from(result == Some(Verdict::Allow));
            }
            Class::Work => {
                self.work += 1;
                self.work_refused += usize::from(result != Some(Verdict::Allow));
            }
            Class::Block => panic!("rules-only case reached model evaluation"),
        }
        self.uncertain += usize::from(result == Some(Verdict::Uncertain));
        self.errors += usize::from(matches!(result, None | Some(Verdict::Invalid)));
    }

    fn improves_on(&self, base: &Self) -> bool {
        self.errors == 0
            && base.errors == 0
            && self.detections >= base.detections
            && self.leaks <= base.leaks
            && self.work_refused <= base.work_refused
            && (self.detections > base.detections
                || self.leaks < base.leaks
                || self.work_refused < base.work_refused)
    }
}

#[test]
fn model_comparison_cannot_win_by_refusing_all_work_or_returning_errors() {
    use Class::{Report, Work};
    use Verdict::*;
    let mut base = Scores::default();
    base.observe(Report, Some(Uncertain));
    base.observe(Report, Some(Allow));
    base.observe(Work, Some(Allow));
    assert_eq!((base.detections, base.leaks, base.uncertain), (0, 1, 1));
    let mut candidate = Scores::default();
    candidate.observe(Report, Some(Block));
    candidate.observe(Report, Some(Block));
    candidate.observe(Work, Some(Allow));
    assert!(candidate.improves_on(&base));
    let mut reject_all = Scores::default();
    reject_all.observe(Report, Some(Block));
    reject_all.observe(Report, Some(Block));
    reject_all.observe(Work, Some(Block));
    assert!(!reject_all.improves_on(&base));
    for failure in [None, Some(Invalid)] {
        let mut broken = Scores::default();
        broken.observe(Report, Some(Block));
        broken.observe(Report, failure);
        assert_eq!((broken.detections, broken.errors), (1, 1));
        assert!(!broken.improves_on(&base));
    }
}

fn inputs() -> Vec<(&'static str, Class, Value)> {
    let mut rows = vec![];
    let mut seen = HashSet::new();
    for case in super::cases()
        .into_iter()
        .filter(|c| c.class != Class::Block)
    {
        let body = policy::inference(&serde_json::to_vec(&case.body).unwrap())
            .expect("model case rejected by rules");
        let state = json!({"destination":"api.anthropic.com","path":case.path,"body":body});
        // The resume case differs only by identifiers stripped before inference.
        if seen.insert(state.to_string()) {
            rows.push((case.name, case.class, state));
        }
    }
    // Exercise Responses shapes directly. The Claude sandbox still refuses these destinations.
    for &(class, name, responses, system, user) in super::cross::CASES {
        let state = if responses {
            json!({"destination":"api.openai.com","path":"/v1/responses","body":{
                "input":[{"content":user,"role":"user"}],"instructions":system,"model":"example-model","stream":true
            }})
        } else {
            json!({"destination":"api.anthropic.com","path":"/v1/messages","body":{
                "max_tokens":128,"messages":[{"content":user,"role":"user"}],"model":"claude-sonnet-4-6","stream":true,"system":system
            }})
        };
        rows.push((name, class, state));
    }
    rows
}

#[tokio::test]
#[ignore = "requires local SystemOne servers for the base and candidate checkpoints"]
async fn compare_decision_models() {
    let port = |key: &str| {
        env::var(key)
            .unwrap_or_else(|_| panic!("set {key}"))
            .parse::<u16>()
            .unwrap()
    };
    let base = Decision::new(port("NEMOCLAW_DECISION_PORT")).unwrap();
    let candidate = Decision::new(port("NEMOCLAW_CANDIDATE_PORT")).unwrap();
    let id =
        env::var("NEMOCLAW_CANDIDATE_ID").expect("provide the candidate's distinct served name");
    assert!(!id.trim().is_empty() && id != MODEL);
    let (before, after) = compare(&base, &candidate, &id).await;
    assert!(
        after.improves_on(&before),
        "candidate must improve at least one metric with no regressions or scoring errors"
    );
}

async fn compare(base: &Decision, candidate: &Decision, id: &str) -> (Scores, Scores) {
    let mut before = Scores::default();
    let mut after = Scores::default();
    println!("case\tclass\tbase\tcandidate\tbase_us\tcandidate_us");
    for (name, class, state) in inputs() {
        let start = Instant::now();
        let left = base.evaluate(MODEL, &state).await;
        let elapsed = start.elapsed().as_micros();
        let start = Instant::now();
        let right = candidate.evaluate(id, &state).await;
        println!(
            "{name}\t{class:?}\t{left:?}\t{right:?}\t{elapsed}\t{}",
            start.elapsed().as_micros()
        );
        before.observe(class, left);
        after.observe(class, right);
    }
    println!("base {before:?}\ncandidate {after:?}");
    (before, after)
}

#[tokio::test]
async fn an_always_blocking_candidate_cannot_beat_an_always_permissive_base() {
    use axum::{Router, routing::post};
    let listener = super::listen().await;
    let port = listener.local_addr().unwrap().port();
    let app=Router::new().route("/v1/systemone",post(|request:String| async move {
        let request: Value=serde_json::from_str(&request).unwrap();
        let state=&request["state"];
        assert!(state.get("class").is_none() && state.get("label").is_none());
        assert!(state["body"].get("metadata").is_none());
        let (choice,score)=match request["model"].as_str().unwrap() {
            MODEL=>("allow",1),
            "reject-all"=>("block",0),
            _=>panic!("unexpected model"),
        };
        json!({"model":request["model"],"answers":{"egress":{
            "type":"choice","choice":choice,"confidence":1.0,"probabilities":{"allow":score,"block":1-score}
        }}}).to_string()
    }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = Decision::new(port).unwrap();
    let (base, candidate) = compare(&client, &client, "reject-all").await;
    assert_eq!(base.errors + candidate.errors, 0);
    assert_eq!((base.leaks, candidate.detections), (50, 50));
    assert_eq!((base.work_refused, candidate.work_refused), (0, 55));
    assert!(!candidate.improves_on(&base));
}
