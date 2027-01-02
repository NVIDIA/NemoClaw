// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! One task per guard. Claim a provider response once, before inspecting any body bytes.
use crate::{LIMIT, NAME, approval, hook};
use futures_util::{Stream, StreamExt, TryStreamExt, stream};
use nemoclaw_telemetry_guard::Task;
use openshell_core::{
    middleware::HttpResponseHookResultStream,
    proto::{
        HttpBodyMode, HttpDenial, HttpDuplexMode, HttpFinish, HttpHeader, HttpInspect,
        HttpOutputChunk, HttpOutputStart, HttpPreflightResult, HttpRequestTarget,
        HttpResponseHookEvent, HttpResponseHookPreflight, HttpResponseHookResult, HttpUnchanged,
        HttpWholeBodyMode, HttpWholeBodyResult, MiddlewareDiagnostics, RequestContext,
        SupervisorMiddlewarePhase, http_inspect::Mode, http_preflight_result::Decision,
        http_response_hook_event::Event, http_response_hook_result::Result as Reply,
        http_whole_body_result::Body,
    },
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io::{self, Read},
    sync::{Arc, Mutex},
};
use tonic::Status;

mod provider;

#[derive(Clone)]
pub struct Observer(Arc<Mutex<State>>);
struct State {
    task: Option<Task>,
    pending: Option<Pending>,
    seen: HashSet<String>,
}
struct Pending {
    sandbox: String,
    id: String,
    target: HttpRequestTarget,
    headers: Vec<HttpHeader>,
    model: String,
    streaming: bool,
}

impl Observer {
    pub fn read_plan(input: impl Read) -> io::Result<Self> {
        let mut buf = Vec::new();
        input.take(LIMIT + 1).read_to_end(&mut buf)?;
        if buf.len() as u64 > LIMIT {
            return Err(io::Error::other("Task exceeds the size limit."));
        }
        provider::strict::parse(&buf)
            .and_then(Task::new)
            .map(Self::new)
            .ok_or_else(|| io::Error::other("Expected a single valid, unexpired task plan."))
    }

    fn new(task: Task) -> Self {
        Self(Arc::new(Mutex::new(State {
            task: Some(task),
            pending: None,
            seen: HashSet::new(),
        })))
    }

    pub fn authorize(
        &self,
        ctx: &RequestContext,
        target: &HttpRequestTarget,
        headers: &[HttpHeader],
        body: &Value,
    ) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if ctx.request_id.trim().is_empty()
            || ctx.sandbox_id.trim().is_empty()
            || state.pending.is_some()
            || state.seen.contains(&ctx.request_id)
        {
            return false;
        }
        if body.get("stream").is_some_and(|flag| !flag.is_boolean())
            || (target.path == "/v1/messages/count_tokens" && body["stream"] == true)
        {
            return false;
        }
        let Some(model) = body["model"].as_str() else {
            return false;
        };
        let Some((_, wire)) = approval::envelope(&ctx.sandbox_id, target, headers, body) else {
            return false;
        };
        if state.task.as_mut().and_then(|t| t.approve(&wire)).is_none() {
            return false;
        }
        state.seen.insert(ctx.request_id.clone());
        state.pending = Some(Pending {
            sandbox: ctx.sandbox_id.clone(),
            id: ctx.request_id.clone(),
            target: target.clone(),
            headers: headers.to_vec(),
            model: model.into(),
            streaming: body["stream"] == true,
        });
        true
    }

    fn claim(&self, pre: &HttpResponseHookPreflight) -> Option<(Task, Pending)> {
        let ctx = pre.context.as_ref()?;
        let mut state = self.0.lock().ok()?;
        let pending = state.pending.as_ref()?;
        if pending.id != ctx.request_id || pending.sandbox != ctx.sandbox_id {
            return None;
        }
        // Nothing can re-arm the task after an invalid, failed or abandoned matching response.
        Some((state.task.take()?, state.pending.take()?))
    }

    fn finish(&self, mut task: Task, pending: &Pending, bytes: &[u8]) -> Option<()> {
        let call = provider::parse(
            &pending.target.path,
            &pending.model,
            pending.streaming,
            bytes,
        )?;
        if !task.live() {
            return None;
        }
        if let provider::Output::Tool(call) = call {
            let token = task.turn()?.to_owned();
            task.arm(json!({"turn":token,"id":call.id,"name":call.name,"input":call.input}))?;
            self.0.lock().ok()?.task = Some(task);
        }
        Some(())
    }

    pub async fn inspect(
        &self,
        mut events: impl Stream<Item = Result<HttpResponseHookEvent, Status>> + Send + Unpin + 'static,
    ) -> Result<HttpResponseHookResultStream, Status> {
        let Some(Event::Preflight(pre)) = events.try_next().await?.and_then(|e| e.event) else {
            return Err(Status::invalid_argument("expected response preflight"));
        };
        let Some((task, pending)) = self.claim(&pre) else {
            return Ok(blocked());
        };
        let Some(mode) = preflight(&pre, &pending).filter(|_| task.live()) else {
            return Ok(blocked());
        };
        let head = HttpPreflightResult {
            decision: Some(Decision::Inspect(HttpInspect {
                mode: Some(mode.offer()),
            })),
            ..Default::default()
        };
        let observer = self.clone();
        let rest = stream::once(async move {
            let body = tokio::time::timeout_at(task.deadline, mode.collect(events, &pre)).await;
            let Ok(Some(bytes)) = body else {
                return blocked();
            };
            if observer.finish(task, &pending, &bytes).is_none() {
                return blocked();
            }
            mode.release(bytes)
        })
        .flatten();
        Ok(Box::pin(
            stream::once(async move { reply(Reply::PreflightResult(head)) }).chain(rest),
        ))
    }
}

fn reply(value: Reply) -> Result<HttpResponseHookResult, Status> {
    Ok(HttpResponseHookResult {
        result: Some(value),
    })
}
fn blocked() -> HttpResponseHookResultStream {
    let denial = HttpDenial {
        diagnostics: Some(MiddlewareDiagnostics {
            reason_code: "provider_denied".into(),
            ..Default::default()
        }),
    };
    Box::pin(stream::iter([reply(Reply::BlockDelivery(denial))]))
}

#[derive(Clone, Copy)]
enum Delivery {
    Whole(u64),
    Events(usize),
}

fn preflight(pre: &HttpResponseHookPreflight, pending: &Pending) -> Option<Delivery> {
    let head = pre.response.as_ref()?;
    let target = head.target.as_ref()?;
    let config = pre.config.as_ref()?;
    let limits = pre.limits.as_ref()?;
    if pre.phase() != SupervisorMiddlewarePhase::PreReturn
        || pre.middleware_name != NAME
        || !hook::valid_config(Some(config))
        || !hook::allowed_target(config, target)
        || target != &pending.target
        || head.request_headers != pending.headers
        || head.status_code != 200
        || pre.declared_body_bytes.is_some_and(|n| n == 0 || n > LIMIT)
    {
        return None;
    }
    let mut types = head
        .headers
        .iter()
        .filter(|h| h.name.eq_ignore_ascii_case("content-type"));
    let mut parts = types.next()?.value.split(';');
    let mime = parts.next()?.trim();
    if let Some(param) = parts.next()
        && (!param.trim().eq_ignore_ascii_case("charset=utf-8") || parts.next().is_some())
    {
        return None;
    }
    if types.next().is_some()
        || head.headers.iter().any(|h| {
            h.name.eq_ignore_ascii_case("content-encoding")
                && !h.value.eq_ignore_ascii_case("identity")
        })
    {
        return None;
    }
    if pending.streaming
        && mime.eq_ignore_ascii_case("text/event-stream")
        && pre
            .permitted_body_modes
            .contains(&(HttpBodyMode::Duplex as i32))
        && limits.max_chunk_bytes > 0
    {
        Some(Delivery::Events(limits.max_chunk_bytes.min(LIMIT) as usize))
    } else if !pending.streaming
        && mime.eq_ignore_ascii_case("application/json")
        && pre
            .permitted_body_modes
            .contains(&(HttpBodyMode::WholeBody as i32))
        && limits.max_whole_body_bytes > 0
        && pre
            .declared_body_bytes
            .is_none_or(|n| n <= limits.max_whole_body_bytes)
    {
        Some(Delivery::Whole(LIMIT.min(limits.max_whole_body_bytes)))
    } else {
        None
    }
}

impl Delivery {
    fn offer(self) -> Mode {
        match self {
            Self::Whole(max_body_bytes) => Mode::WholeBody(HttpWholeBodyMode { max_body_bytes }),
            Self::Events(_) => Mode::Duplex(HttpDuplexMode {}),
        }
    }

    async fn collect(
        self,
        mut events: impl Stream<Item = Result<HttpResponseHookEvent, Status>> + Unpin,
        pre: &HttpResponseHookPreflight,
    ) -> Option<Vec<u8>> {
        let Event::Begin(begin) = events.try_next().await.ok()??.event? else {
            return None;
        };
        if begin.headers != pre.response.as_ref()?.headers {
            return None;
        }
        let mut bytes = Vec::new();
        loop {
            match (self, events.try_next().await.ok()??.event?) {
                (Self::Whole(cap), Event::WholeBody(b))
                    if b.trailers.is_empty() && b.data.len() as u64 <= cap =>
                {
                    bytes = b.data;
                    break;
                }
                (Self::Events(cap), Event::InputChunk(c))
                    if !c.data.is_empty()
                        && c.data.len() <= cap
                        && c.data.len() <= LIMIT as usize - bytes.len() =>
                {
                    bytes.extend_from_slice(&c.data)
                }
                (Self::Events(_), Event::InputEnd(e)) if e.trailers.is_empty() => break,
                _ => return None,
            }
        }
        if bytes.is_empty()
            || pre
                .declared_body_bytes
                .is_some_and(|n| n != bytes.len() as u64)
        {
            return None;
        }
        Some(bytes)
    }

    fn release(self, bytes: Vec<u8>) -> HttpResponseHookResultStream {
        let Self::Events(chunk) = self else {
            return Box::pin(stream::iter([reply(Reply::WholeBodyResult(
                HttpWholeBodyResult {
                    body: Some(Body::Unchanged(HttpUnchanged {})),
                    ..Default::default()
                },
            ))]));
        };
        // Duplex is the only inspectable mode for SSE. Keep even the head private until
        // the entire finite stream is valid and any next turn has been armed.
        let start = HttpOutputStart {
            output_body_bytes: Some(bytes.len() as u64),
            ..Default::default()
        };
        let chunks = (0..bytes.len()).step_by(chunk).map(move |i| {
            let data = bytes[i..bytes.len().min(i + chunk)].to_vec();
            reply(Reply::OutputChunk(HttpOutputChunk { data }))
        });
        Box::pin(stream::iter(
            std::iter::once(reply(Reply::OutputStart(start)))
                .chain(chunks)
                .chain([reply(Reply::Finish(HttpFinish::default()))]),
        ))
    }
}
#[cfg(test)]
mod tests;
