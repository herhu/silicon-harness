use anyhow::Result;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use silicon_core::agent::{AgentEvent, AgentRuntime};
use std::sync::Arc;
use tokio::sync::{Mutex, mpsc};

#[derive(Clone)]
struct ServerState {
    runtime: Arc<Mutex<AgentRuntime>>,
}

#[derive(Debug, Deserialize)]
struct ChatReq {
    messages: Vec<ChatReqMessage>,
}

#[derive(Debug, Deserialize)]
struct ChatReqMessage {
    role: String,
    content: Value,
}

/// Exposes `silicon-harness` as an OpenAI-compatible "Agent-as-a-Model" HTTP gateway
/// (`GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/compact`).
pub async fn run_http_gateway(bind_addr: &str, runtime: Arc<Mutex<AgentRuntime>>) -> Result<()> {
    {
        let mut guard = runtime.lock().await;
        guard.interactive_approvals = false;
    }

    let state = ServerState { runtime };
    let app = Router::new()
        .route("/v1/models", get(list_models))
        .route("/v1/chat/completions", post(chat_completions))
        .route("/v1/compact", post(trigger_compact))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    println!("Silicon Harness OpenAI-compatible gateway listening on http://{bind_addr}");
    println!("  GET  http://{bind_addr}/v1/models");
    println!("  POST http://{bind_addr}/v1/chat/completions");
    println!("  POST http://{bind_addr}/v1/compact");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn list_models(State(state): State<ServerState>) -> Json<Value> {
    let model_id = state.runtime.lock().await.profile.model_id.clone();
    Json(json!({
        "object": "list",
        "data": [{
            "id": format!("silicon-harness/{model_id}"),
            "object": "model",
            "owned_by": "silicon-harness"
        }]
    }))
}

async fn chat_completions(
    State(state): State<ServerState>,
    Json(req): Json<ChatReq>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let last_user = req
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "user")
        .map(|m| {
            m.content
                .as_str()
                .map(ToString::to_string)
                .unwrap_or_else(|| m.content.to_string())
        })
        .unwrap_or_default();

    let (tx, mut rx) = mpsc::unbounded_channel::<AgentEvent>();
    let rt = Arc::clone(&state.runtime);
    let handle = tokio::spawn(async move {
        let mut guard = rt.lock().await;
        guard.run_turn(&last_user, tx).await
    });

    let mut reply = String::new();
    let mut prompt_tokens = 0usize;
    while let Some(ev) = rx.recv().await {
        match ev {
            AgentEvent::AssistantChunk(c) => reply = c,
            AgentEvent::TurnDone {
                prompt_tokens: pt, ..
            } => prompt_tokens = pt,
            _ => {}
        }
    }

    handle
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let model_id = state.runtime.lock().await.profile.model_id.clone();
    Ok(Json(json!({
        "id": format!("chatcmpl-{}", Utc::now().timestamp_millis()),
        "object": "chat.completion",
        "created": Utc::now().timestamp(),
        "model": format!("silicon-harness/{model_id}"),
        "choices": [{
            "index": 0,
            "message": { "role": "assistant", "content": reply },
            "finish_reason": "stop"
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": (reply.len() / 4).max(1),
            "total_tokens": prompt_tokens + (reply.len() / 4).max(1)
        }
    })))
}

async fn trigger_compact(
    State(state): State<ServerState>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let mut guard = state.runtime.lock().await;
    let rep = guard
        .compact_now(false, None)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(serde_json::to_value(rep).unwrap_or(Value::Null)))
}
