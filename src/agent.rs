use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::config::{self, EndpointEntry, Yaml};
use crate::handlebars::apply_locals;
use crate::provider::{
    render_tools, Endpoint, Generic, InferenceRequest, Message, ProviderError, SystemOneDecider,
    Channel, ToolCall, ToolSpec,
};
use crate::switch::{self, Answer, Decider, Domain, Ended, Mode, Outcome, SwitchError};

pub const FALLBACK_DEFAULT_MODEL: &str = "local-server:default";
pub const FALLBACK_CONTEXT_WINDOW: u64 = 32_768;
pub const DEFAULT_MAX_TOOLS: usize = 256;

pub const CANONICAL: [&str; 1] = ["generic"];

pub fn alias_target(name: &str) -> Option<&'static str> {
    match name {
        "local-server" | "llama-server" | "openai" | "systemone" | "meta" | "muse" => {
            Some("generic")
        }
        _ => None,
    }
}

pub fn resolve_provider_id(name: &str) -> String {
    alias_target(name).map(|s| s.to_string()).unwrap_or_else(|| name.to_string())
}

pub fn known_provider_ids() -> Vec<&'static str> {
    vec![
        "generic",
        "local-server",
        "openai",
        "systemone",
        "meta",
        "muse",
    ]
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Quirks {
    pub tool_choice: Option<String>,
    pub stream: Option<bool>,
    pub decisions: Option<bool>,
    pub tool_images: Option<bool>,
}

impl Quirks {
    fn from_entry(e: &EndpointEntry) -> Option<Quirks> {
        let q = Quirks {
            tool_choice: e.tool_choice.clone(),
            stream: e.stream,
            decisions: e.decisions,
            tool_images: e.tool_images,
        };
        if q == Quirks::default() {
            None
        } else {
            Some(q)
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Builtin {
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub quirks: Option<Quirks>,
}

fn ferry_tool_images(messages: Vec<Message>) -> Vec<Message> {
    let mut out = Vec::with_capacity(messages.len() + 2);
    for m in messages {
        let is_tool = m.role == "tool";
        let Some(Value::Array(parts)) = m.content.as_ref() else {
            out.push(m);
            continue;
        };
        let has_images = parts
            .iter()
            .any(|p| p.get("type").and_then(Value::as_str) == Some("image_url"));
        if !is_tool || !has_images {
            out.push(m);
            continue;
        }
        let mut text_parts: Vec<Value> = Vec::new();
        let mut images: Vec<Value> = Vec::new();
        for p in parts {
            if p.get("type").and_then(Value::as_str) == Some("image_url") {
                images.push(p.clone());
            } else {
                text_parts.push(p.clone());
            }
        }
        let mut tool_msg = m;
        tool_msg.content = Some(Value::Array(text_parts));
        out.push(tool_msg);
        let mut user_parts = vec![serde_json::json!(
            {"type": "text", "text": "The tool result above carries this image — look at it directly:"}
        )];
        user_parts.extend(images);
        out.push(Message {
            role: "user".into(),
            content: Some(Value::Array(user_parts)),
            tool_calls: None,
            tool_call_id: None,
            reasoning_content: None,
        });
    }
    out
}

pub fn builtin_endpoint(provider: &str) -> Option<Builtin> {
    match provider {
        "local-server" => Some(Builtin {
            base_url: Some(
                config::read_env("LOCAL_SERVER_BASE_URL")
                    .or_else(|| config::read_env("LLAMA_SERVER_BASE_URL"))
                    .unwrap_or_else(|| "http://127.0.0.1:1234".into()),
            ),
            api_key: Some(
                config::read_env("LOCAL_SERVER_API_KEY")
                    .or_else(|| config::read_env("LLAMA_SERVER_API_KEY"))
                    .unwrap_or_default(),
            ),
            quirks: None,
        }),
        "systemone" => Some(Builtin {
            base_url: Some(
                config::read_env("SYSTEMONE_URL").unwrap_or_else(|| "http://127.0.0.1:1237".into()),
            ),
            api_key: Some(config::read_env("SYSTEMONE_API_KEY").unwrap_or_default()),
            quirks: Some(Quirks {
                decisions: Some(true),
                ..Default::default()
            }),
        }),
        "openai" => Some(Builtin {
            base_url: Some(
                config::read_env("OPENAI_BASE_URL").unwrap_or_else(|| "https://api.openai.com".into()),
            ),
            api_key: None,
            quirks: None,
        }),
        "meta" => Some(Builtin {
            base_url: Some(
                config::read_env("META_BASE_URL").unwrap_or_else(|| "https://api.meta.ai".into()),
            ),
            api_key: Some(
                config::read_env("META_API_KEY")
                    .or_else(|| config::read_env("MUSE_API_KEY"))
                    .unwrap_or_default(),
            ),
            quirks: Some(Quirks {
                tool_choice: Some("auto".into()),
                stream: Some(false),
                decisions: None,
                tool_images: Some(false),
            }),
        }),
        _ => None,
    }
}

fn env_stem(provider: &str) -> String {
    provider.to_uppercase().replace('-', "_")
}

pub fn normalize_gateway_provider(name: &str) -> String {
    match name {
        "llama-server" => "local-server".to_string(),
        "muse" => "meta".to_string(),
        other => other.to_string(),
    }
}

pub fn split_provider_model(spec: &str) -> (String, String) {
    let s = spec.trim();
    if let Some(idx) = s.find(':') {
        if idx > 0 {
            return (s[..idx].to_string(), s[idx + 1..].to_string());
        }
    }
    ("generic".to_string(), s.to_string())
}

pub fn resolve_default_model() -> String {
    config::read_user_default_model().unwrap_or_else(|| FALLBACK_DEFAULT_MODEL.to_string())
}

pub fn queue_spec(model: &str) -> String {
    let spec = if model == "default" {
        resolve_default_model()
    } else {
        model.to_string()
    };
    let (raw_provider, m) = split_provider_model(&spec);
    format!("{}:{}", normalize_gateway_provider(&raw_provider), m)
}

fn pick_window(group: &BTreeMap<String, Yaml>, key: &str) -> Option<u64> {
    let n = group.get(key)?.as_i64()?;
    if n > 0 {
        Some(n as u64)
    } else {
        None
    }
}

pub fn resolve_model_entry<'a>(
    entry: &'a config::ProviderEntry,
    want: &str,
) -> Option<&'a config::ModelEntry> {
    let want = want.trim();
    if want.is_empty() {
        return None;
    }
    for m in &entry.models {
        if m.id == want {
            return Some(m);
        }
    }
    for m in &entry.models {
        if m.id.to_lowercase() == want.to_lowercase() {
            return Some(m);
        }
    }
    for m in &entry.models {
        if m.id.starts_with(&format!("{want}/")) {
            return Some(m);
        }
    }
    for m in &entry.models {
        let tail = m.id.rsplit('/').next().unwrap_or(&m.id);
        if tail == want {
            return Some(m);
        }
    }
    None
}

fn merge_compat(base: Option<&Value>, over: Option<&Value>) -> Option<Value> {
    match (base, over) {
        (None, None) => None,
        (None, Some(o)) => Some(o.clone()),
        (Some(b), None) => Some(b.clone()),
        (Some(b), Some(o)) => {
            let (Some(b), Some(o)) = (b.as_object(), o.as_object()) else {
                return Some(o.clone());
            };
            let mut out = b.clone();
            for (k, v) in o {
                match (out.get(k), v.as_object()) {
                    (Some(Value::Object(_)), Some(_)) => {
                        let merged = merge_compat(out.get(k), Some(v));
                        if let Some(m) = merged {
                            out.insert(k.clone(), m);
                        }
                    }
                    _ => {
                        out.insert(k.clone(), v.clone());
                    }
                }
            }
            Some(Value::Object(out))
        }
    }
}

fn provider_names(provider: &str) -> Vec<&str> {
    let mut names = vec![provider];
    match provider {
        "llama-server" => names.push("local-server"),
        "meta" => names.push("muse"),
        "muse" => names.push("meta"),
        _ => {}
    }
    names
}

pub fn resolve_context_window(spec: &str) -> u64 {
    let (raw_provider, model) = split_provider_model(spec);
    let provider = normalize_gateway_provider(&raw_provider);
    let cfg = config::read_user_config();
    if let Some(entry) = config::read_user_providers().get(&provider) {
        if let Some(m) = resolve_model_entry(entry, &model) {
            if let Some(n) = m.context_window {
                return n;
            }
        }
        if let Some(d) = entry.models.iter().find(|m| m.id == "default") {
            if let Some(n) = d.context_window {
                return n;
            }
        }
        return FALLBACK_CONTEXT_WINDOW;
    }
    let Some(windows) = cfg.get("context_windows").and_then(|w| w.as_map()) else {
        return FALLBACK_CONTEXT_WINDOW;
    };
    let mut groups: Vec<&BTreeMap<String, Yaml>> = Vec::new();
    for name in provider_names(&provider) {
        if let Some(g) = windows.get(name).and_then(|g| g.as_map()) {
            if !groups.iter().any(|existing| std::ptr::eq(*existing, g)) {
                groups.push(g);
            }
        }
    }
    if groups.is_empty() {
        return FALLBACK_CONTEXT_WINDOW;
    }
    for g in &groups {
        if let Some(n) = pick_window(g, &model) {
            return n;
        }
    }
    if !model.is_empty() {
        let lower = model.to_lowercase();
        for g in &groups {
            for (k, v) in g.iter() {
                if k.to_lowercase() == lower {
                    if let Some(n) = v.as_i64() {
                        if n > 0 {
                            return n as u64;
                        }
                    }
                }
            }
        }
    }
    for g in &groups {
        if let Some(n) = pick_window(g, "default") {
            return n;
        }
    }
    FALLBACK_CONTEXT_WINDOW
}

pub fn resolve_concurrency(spec: &str) -> usize {
    let (provider, model) = split_provider_model(spec);
    let cfg = config::read_user_config();
    let pick = |g: &BTreeMap<String, Yaml>, key: &str| -> Option<usize> {
        let n = g.get(key)?.as_i64()?;
        if n > 0 {
            Some(n as usize)
        } else {
            None
        }
    };
    let mut groups: Vec<&BTreeMap<String, Yaml>> = Vec::new();
    if let Some(providers) = cfg.get("providers").and_then(|p| p.as_map()) {
        for name in provider_names(&provider) {
            let conc = providers
                .get(name)
                .and_then(|e| e.as_map())
                .and_then(|e| e.get("concurrency"));
            if let Some(n) = conc.and_then(|c| c.as_i64()) {
                if n > 0 {
                    return n as usize;
                }
            }
            if let Some(g) = conc.and_then(|c| c.as_map()) {
                if !groups.iter().any(|existing| std::ptr::eq(*existing, g)) {
                    groups.push(g);
                }
            }
        }
    }
    if let Some(group) = cfg.get("concurrency").and_then(|w| w.as_map()) {
        for name in provider_names(&provider) {
            if let Some(g) = group.get(name).and_then(|g| g.as_map()) {
                if !groups.iter().any(|existing| std::ptr::eq(*existing, g)) {
                    groups.push(g);
                }
            }
        }
    }
    if groups.is_empty() {
        return 1;
    }
    for g in &groups {
        if let Some(n) = pick(g, &model) {
            return n;
        }
    }
    if !model.is_empty() {
        let lower = model.to_lowercase();
        for g in &groups {
            for (k, v) in g.iter() {
                if k.to_lowercase() == lower {
                    if let Some(n) = v.as_i64() {
                        if n > 0 {
                            return n as usize;
                        }
                    }
                }
            }
        }
    }
    for g in &groups {
        if let Some(n) = pick(g, "default") {
            return n;
        }
    }
    1
}

pub fn list_models() -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut add = |spec: String| {
        if !spec.is_empty() && seen.insert(spec.clone()) {
            out.push(spec);
        }
    };
    for (raw_provider, entry) in config::read_user_providers() {
        let provider = normalize_gateway_provider(&raw_provider);
        for m in &entry.models {
            add(format!("{provider}:{}", m.id));
        }
    }
    if let Some(windows) = config::read_user_config()
        .get("context_windows")
        .and_then(|w| w.as_map())
    {
        for (raw_provider, models) in windows {
            let provider = normalize_gateway_provider(raw_provider);
            let Some(models) = models.as_map() else {
                continue;
            };
            for id in models.keys() {
                add(format!("{provider}:{id}"));
            }
        }
    }
    out
}

#[derive(Debug)]
pub enum AgentError {
    UnknownProvider(String),
    BadModelSpec(String),
    NoDecisionModel(String),
    Provider(ProviderError),
    Switch(SwitchError),
    Tool(String),
    MaxTurns(String),
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AgentError::UnknownProvider(m)
            | AgentError::BadModelSpec(m)
            | AgentError::NoDecisionModel(m)
            | AgentError::Tool(m)
            | AgentError::MaxTurns(m) => write!(f, "{m}"),
            AgentError::Provider(e) => write!(f, "{e}"),
            AgentError::Switch(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for AgentError {}

impl From<ProviderError> for AgentError {
    fn from(e: ProviderError) -> Self {
        AgentError::Provider(e)
    }
}

impl From<SwitchError> for AgentError {
    fn from(e: SwitchError) -> Self {
        AgentError::Switch(e)
    }
}

#[derive(Debug)]
pub enum TurnEvent<'a> {
    Queued { spec: &'a str, position: usize },
    Delta { text: &'a str, channel: Channel },
    ToolCall {
        id: &'a str,
        name: &'a str,
        args: &'a Value,
    },
    ToolResult {
        id: &'a str,
        name: &'a str,
        text: &'a str,
    },
}

pub type ToolHandler = std::sync::Arc<dyn Fn(&Value) -> Result<String, String> + Send + Sync>;

pub struct Tool {
    pub spec: ToolSpec,
    pub handler: ToolHandler,
    pub ends_turn: bool,
}

#[derive(Clone, Default)]
pub struct Factory {
    pub model: Option<String>,
    pub decision_model: Option<String>,
    pub decision_via: Option<DecisionVia>,
    pub system_prompt: Option<String>,
    pub locals: Option<Value>,
    pub tool_choice: Option<Value>,
    pub max_tokens: Option<u64>,
    pub temperature: Option<f64>,
    pub reasoning_effort: Option<String>,
    pub max_turns: Option<usize>,
    pub max_tools: Option<usize>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub ca_file: Option<String>,
    pub proxy: Option<String>,
    /// Extra headers applied to every request this agent sends (gateway
    /// metadata: session/turn/agent/model prefs).
    pub headers: Option<Vec<(String, String)>>,
    pub retain_history: Option<bool>,
    pub slot: Option<std::sync::Arc<crate::queue::Permit>>,
    pub parallel_tools: Option<bool>,
    pub message_filter: Option<std::sync::Arc<dyn Fn(Message) -> Message + Send + Sync>>,
}

impl std::fmt::Debug for Factory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Factory")
            .field("model", &self.model)
            .field("decision_model", &self.decision_model)
            .field("decision_via", &self.decision_via)
            .field("system_prompt", &self.system_prompt)
            .field("locals", &self.locals)
            .field("tool_choice", &self.tool_choice)
            .field("max_tokens", &self.max_tokens)
            .field("temperature", &self.temperature)
            .field("reasoning_effort", &self.reasoning_effort)
            .field("max_turns", &self.max_turns)
            .field("max_tools", &self.max_tools)
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key)
            .field("ca_file", &self.ca_file)
            .field("proxy", &self.proxy)
            .field("retain_history", &self.retain_history)
            .field("parallel_tools", &self.parallel_tools)
            .field(
                "message_filter",
                &self.message_filter.as_ref().map(|_| "<message_filter>"),
            )
            .finish()
    }
}

#[derive(Debug, Clone)]
pub struct ContextRow {
    pub id: String,
    pub visible: bool,
    pub message: Message,
}

fn is_tool_call_only(m: &Message) -> bool {
    if m.role != "assistant" {
        return false;
    }
    let has_calls = m.tool_calls.as_ref().map(|c| !c.is_empty()).unwrap_or(false);
    if !has_calls {
        return false;
    }
    match &m.content {
        None => true,
        Some(v) => v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false),
    }
}

fn new_ctx_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(1);
    format!("ctx_{}", N.fetch_add(1, Ordering::Relaxed))
}

pub struct Agent {
    pub provider: String,
    pub model: String,
    pub bound_spec: String,
    pub client: Generic,
    pub endpoint_quirks: Option<Quirks>,
    pub api: String,
    pub compat: Option<Value>,
    pub upstream_model: String,
    pub system_prompt: Option<String>,
    pub context_window_size: u64,
    pub tool_choice: Option<Value>,
    pub max_tokens: Option<u64>,
    pub temperature: Option<f64>,
    pub reasoning_effort: Option<String>,
    pub max_turns: usize,
    pub max_tools: usize,
    pub tools: BTreeMap<String, Tool>,
    pub retain_history: bool,
    pub parallel_tools: bool,
    pub message_filter: Option<std::sync::Arc<dyn Fn(Message) -> Message + Send + Sync>>,
    pub tool_list_filter: Option<std::sync::Arc<dyn Fn(&str) -> bool + Send + Sync>>,
    context_window: std::sync::Mutex<Vec<ContextRow>>,
    pub last_usage: std::sync::Mutex<Option<crate::provider::TokenUsage>>,
    pub last_finish_reason: std::sync::Mutex<Option<String>>,
    slot: Option<std::sync::Arc<crate::queue::Permit>>,

    pub decision_provider: Option<String>,
    pub decision_model: Option<String>,
    pub decision_spec: Option<String>,
    pub decision_upstream: Option<String>,
    decision_client: Option<Generic>,
    decision_llm: Option<String>,
    decision_gateway: Gateway,
}

#[derive(Clone, Debug, Default)]
pub struct Gateway {
    pub proxy: Option<String>,
    pub api_key: Option<String>,
    pub ca_file: Option<String>,
    pub headers: Option<Vec<(String, String)>>,
}

impl std::fmt::Debug for Agent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Agent")
            .field("provider", &self.provider)
            .field("model", &self.model)
            .field("bound_spec", &self.bound_spec)
            .field("base_url", &self.client.base_url())
            .field("endpoint_quirks", &self.endpoint_quirks)
            .field("context_window_size", &self.context_window_size)
            .field("max_turns", &self.max_turns)
            .field("tools", &self.tools.keys().collect::<Vec<_>>())
            .field("decision_spec", &self.decision_spec)
            .finish()
    }
}

pub struct ResolvedEndpoint {
    pub endpoint: Endpoint,
    pub quirks: Option<Quirks>,
    pub api: String,
    pub compat: Option<Value>,
    pub upstream_model: String,
}

fn resolve_endpoint(provider: &str, model: &str) -> Result<ResolvedEndpoint, AgentError> {
    if let Some(entry) = config::read_user_providers().get(provider) {
        let resolved = resolve_model_entry(entry, model);
        let Some(found) = resolved else {
            let mut available: Vec<String> =
                entry.models.iter().map(|m| m.id.clone()).collect();
            if available.is_empty() {
                available.push("(none)".to_string());
            }
            return Err(AgentError::UnknownProvider(format!(
                "Unknown model \"{model}\" for provider \"{provider}\". Available: {} — add it to the \n                 `providers` map in {}.",
                available.join(", "),
                config::user_config_path().display()
            )));
        };
        let url = found
            .base_url
            .clone()
            .or_else(|| entry.base_url.clone())
            .unwrap_or_default();
        let compat = merge_compat(entry.compat.as_ref(), found.compat.as_ref());
        let pq = Quirks {
            tool_choice: entry.tool_choice.clone(),
            stream: entry.stream,
            decisions: entry.decisions,
            tool_images: entry.tool_images,
        };
        let quirks = if pq == Quirks::default() {
            None
        } else {
            Some(pq)
        };
        let api = found
            .api
            .clone()
            .or_else(|| entry.api.clone())
            .unwrap_or_else(|| "openai-completions".to_string());
        return Ok(ResolvedEndpoint {
            endpoint: Endpoint {
                base_url: apply_locals(&url, Some(&json!({ "model": model })))
                    .trim()
                    .to_string(),
                api_key: entry.api_key.clone().filter(|k| !k.is_empty()),
                ca_file: entry.ca_file.clone(),
                api: Some(api.clone()),
                compat: compat.clone(),
                headers: Vec::new(),
            },
            quirks,
            api,
            compat,
            upstream_model: found.id.clone(),
        });
    }
    let eps = config::read_user_endpoints();
    if let Some(ep) = eps.get(provider) {
        let stem = env_stem(provider);
        let url = apply_locals(&ep.url, Some(&json!({ "model": model })));
        let api_key = match &ep.api_key {
            Some(k) => Some(k.clone()),
            None => config::read_env(&format!("{stem}_API_KEY")),
        };
        let ca_file = ep
            .ca_file
            .clone()
            .or_else(|| config::read_env(&format!("{stem}_CA_FILE")));
        let quirks = Quirks::from_entry(ep)
            .or_else(|| builtin_endpoint(provider).and_then(|b| b.quirks));
        return Ok(ResolvedEndpoint {
            endpoint: Endpoint {
                base_url: url.trim().to_string(),
                api_key,
                ca_file,
                api: None,
                compat: None,
                headers: Vec::new(),
            },
            quirks,
            api: "openai-completions".to_string(),
            compat: None,
            upstream_model: model.to_string(),
        });
    }
    if let Some(b) = builtin_endpoint(provider) {
        return Ok(ResolvedEndpoint {
            endpoint: Endpoint {
                base_url: b.base_url.unwrap_or_default(),
                api_key: b.api_key,
                ca_file: None,
                api: None,
                compat: None,
                headers: Vec::new(),
            },
            quirks: b.quirks,
            api: "openai-completions".to_string(),
            compat: None,
            upstream_model: model.to_string(),
        });
    }
    Ok(ResolvedEndpoint {
        endpoint: Endpoint::default(),
        quirks: None,
        api: "openai-completions".to_string(),
        compat: None,
        upstream_model: model.to_string(),
    })
}

impl Agent {
    pub fn factory(opts: Factory) -> Result<Self, AgentError> {
        let proxy = crate::provider::normalize_proxy(opts.proxy.as_deref());
        let spec = match &opts.model {
            Some(m) if !m.trim().is_empty() => m.trim().to_string(),
            _ => resolve_default_model(),
        };
        // Gateway (proxy) mode: `default` travels verbatim — the gateway
        // resolves it per request. Only standalone mode falls back to the
        // agl-configured default here.
        let spec = if spec == "default" && proxy.is_empty() {
            resolve_default_model()
        } else {
            spec
        };

        let (raw_provider, model) = split_provider_model(&spec);
        let provider = normalize_gateway_provider(&raw_provider);

        let (mut endpoint, quirks, api, compat, upstream, model, bound_spec) =
            if !proxy.is_empty() {
                (
                    Endpoint {
                        base_url: opts.base_url.clone().unwrap_or(proxy),
                        api_key: opts.api_key.clone(),
                        ca_file: opts.ca_file.clone(),
                        api: None,
                        compat: None,
                        headers: Vec::new(),
                    },
                None,
                "openai-completions".to_string(),
                None,
                spec.clone(),
                spec.clone(),
                spec.clone(),
            )
        } else {
            let canonical = resolve_provider_id(&provider);
            if !CANONICAL.contains(&canonical.as_str())
                && !config::read_user_providers().contains_key(&provider)
                && !config::read_user_endpoints().contains_key(&provider)
            {
                return Err(AgentError::UnknownProvider(format!(
                    "Unknown AI provider: {provider}. Known: {} — or add it to the \
                     `providers` map in {}.",
                    known_provider_ids().join(", "),
                    config::user_config_path().display()
                )));
            }
            let r = resolve_endpoint(&provider, &model)?;
            let mut ep = r.endpoint;
            if let Some(b) = &opts.base_url {
                ep.base_url = b.clone();
            }
            if opts.api_key.is_some() {
                ep.api_key = opts.api_key.clone();
            }
            if opts.ca_file.is_some() {
                ep.ca_file = opts.ca_file.clone();
            }
            let bs = queue_spec(&spec);
            (ep, r.quirks, r.api, r.compat, r.upstream_model, model, bs)
        };

        if let Some(h) = opts.headers.as_ref() {
            endpoint.headers = h.clone();
        }
        let client = Generic::new(endpoint)?;
        let system_prompt = opts
            .system_prompt
            .as_ref()
            .map(|p| apply_locals(p, opts.locals.as_ref()));

        let mut agent = Agent {
            provider,
            model,
            context_window_size: resolve_context_window(&bound_spec),
            bound_spec,
            slot: opts.slot,
            client,
            endpoint_quirks: quirks,
            api,
            compat,
            upstream_model: upstream,
            system_prompt,
            tool_choice: opts.tool_choice,
            max_tokens: opts.max_tokens,
            temperature: opts.temperature,
            reasoning_effort: opts.reasoning_effort,
            max_turns: match opts.max_turns.unwrap_or(5) {
                0 => usize::MAX,
                n => n.max(1),
            },
            max_tools: opts.max_tools.unwrap_or(DEFAULT_MAX_TOOLS),
            tools: BTreeMap::new(),
            retain_history: opts.retain_history.unwrap_or(false),
            parallel_tools: opts.parallel_tools.unwrap_or(false),
            message_filter: opts.message_filter,
            tool_list_filter: None,
            context_window: std::sync::Mutex::new(Vec::new()),
            last_usage: std::sync::Mutex::new(None),
            last_finish_reason: std::sync::Mutex::new(None),
            decision_provider: None,
            decision_model: None,
            decision_spec: None,
            decision_upstream: None,
            decision_client: None,
            decision_llm: None,
            decision_gateway: Gateway {
                proxy: opts.proxy.clone(),
                api_key: opts.api_key.clone(),
                ca_file: opts.ca_file.clone(),
                headers: opts.headers.clone(),
            },
        };

        if let Some(dm) = &opts.decision_model {
            match opts.decision_via.unwrap_or_default() {
                DecisionVia::SystemOne => agent.bind_decision_model(dm)?,
                DecisionVia::Llm => {
                    agent.decision_spec = Some(dm.trim().to_string());
                    agent.decision_llm = Some(dm.trim().to_string());
                }
            }
        }
        Ok(agent)
    }

    pub fn bind_decision_model(&mut self, spec: &str) -> Result<(), AgentError> {
        let resolved = spec.trim();
        let idx = resolved.find(':');
        let Some(idx) = idx.filter(|i| *i > 0 && *i < resolved.len() - 1) else {
            return Err(AgentError::BadModelSpec(format!(
                "Invalid decision_model format: {resolved}. Expected \"provider:model\" \
                 (e.g. systemone:default)."
            )));
        };
        let provider = normalize_gateway_provider(&resolved[..idx]);
        let model = resolved[idx + 1..].to_string();

        let canonical = resolve_provider_id(&provider);
        let in_map = config::read_user_providers().contains_key(&provider)
            || config::read_user_endpoints().contains_key(&provider);
        if !CANONICAL.contains(&canonical.as_str()) && !in_map {
            return Err(AgentError::UnknownProvider(format!(
                "Unknown decision provider: {provider}. Known: {} — or add it to the \
                 `providers` map in {}.",
                known_provider_ids().join(", "),
                config::user_config_path().display()
            )));
        }

        let r = resolve_endpoint(&provider, &model)?;
        if r.endpoint.base_url.trim().is_empty() {
            return Err(AgentError::NoDecisionModel(format!(
                "No endpoint for decision provider \"{provider}\" — add it to the `endpoints` \
                 map in {} (e.g. `systemone: http://127.0.0.1:1237`) or set SYSTEMONE_URL.",
                config::user_config_path().display()
            )));
        }
        self.decision_client = Some(Generic::new(r.endpoint)?);
        self.decision_spec = Some(format!("{provider}:{model}"));
        self.decision_provider = Some(provider);
        self.decision_model = Some(model);
        self.decision_upstream = Some(r.upstream_model);
        Ok(())
    }

    pub fn decision_base_url(&self) -> Option<&str> {
        self.decision_client.as_ref().map(|c| c.base_url())
    }

    pub fn tool(
        &mut self,
        name: &str,
        description: &str,
        properties: Value,
        required: Vec<String>,
        handler: impl Fn(&Value) -> Result<String, String> + Send + Sync + 'static,
    ) -> Result<(), AgentError> {
        if name.is_empty() {
            return Err(AgentError::Tool("Tool: name must be non-empty".into()));
        }
        if self.max_tools < 1 {
            return Err(AgentError::Tool("max_tools must be a positive integer".into()));
        }
        if !self.tools.contains_key(name) && self.tools.len() >= self.max_tools {
            return Err(AgentError::Tool(format!(
                "Tool limit exceeded: maximum {} tools allowed",
                self.max_tools
            )));
        }
        self.tools.insert(
            name.to_string(),
            Tool {
                spec: ToolSpec {
                    name: name.to_string(),
                    description: description.to_string(),
                    properties,
                    required,
                },
                handler: std::sync::Arc::new(handler),
                ends_turn: false,
            },
        );
        Ok(())
    }

    pub fn end_turn_after(&mut self, name: &str) -> bool {
        match self.tools.get_mut(name) {
            Some(tool) => {
                tool.ends_turn = true;
                true
            }
            None => false,
        }
    }

    pub fn render_tools(&self) -> Value {
        let specs: BTreeMap<String, ToolSpec> = self
            .tools
            .iter()
            .map(|(k, v)| (k.clone(), v.spec.clone()))
            .collect();
        render_tools(&specs)
    }

    fn build_request(&self, messages: Vec<Message>) -> InferenceRequest {
        let has_tools = !self.tools.is_empty();
        let mut tool_choice = self.tool_choice.clone();
        if let Some(q) = &self.endpoint_quirks {
            if let Some(tc) = &q.tool_choice {
                if has_tools || tool_choice.is_some() {
                    tool_choice = Some(Value::String(tc.clone()));
                }
            }
        }
        InferenceRequest {
            model: self.upstream_model.clone(),
            messages,
            tools: if has_tools {
                Some(self.render_tools())
            } else {
                None
            },
            tool_choice,
            max_tokens: self.max_tokens,
            temperature: self.temperature,
            top_p: None,
            reasoning_effort: self.reasoning_effort.clone(),
            chat_template_kwargs: None,
        }
    }

    pub fn may_stream(&self, requested: bool) -> bool {
        match self.endpoint_quirks.as_ref().and_then(|q| q.stream) {
            Some(false) => false,
            _ => requested,
        }
    }

    async fn run_tools(&self, calls: &[ToolCall]) -> Vec<String> {
        let mut out = Vec::with_capacity(calls.len());
        for call in calls {
            out.push(self.invoke_tool(call));
            tokio::task::yield_now().await;
        }
        out
    }

    fn invoke_tool(&self, call: &ToolCall) -> String {
        let raw = &call.function.arguments;
        let args: Value = if raw.trim().is_empty() {
            json!({})
        } else {
            match serde_json::from_str(raw) {
                Ok(v) => v,
                Err(e) => {
                    return json!({
                        "error": format!("invalid tool arguments (possibly truncated): {e}"),
                        "raw": raw.chars().take(400).collect::<String>(),
                    })
                    .to_string();
                }
            }
        };
        match self.tools.get(&call.function.name) {
            Some(t) => (t.handler)(&args).unwrap_or_else(|e| format!("error: {e}")),
            None => {
                let filter = self.tool_list_filter.clone();
                let known: Vec<&str> = self
                    .tools
                    .keys()
                    .filter(|name| filter.as_ref().map_or(true, |keep| keep(name)))
                    .map(String::as_str)
                    .collect();
                if known.is_empty() {
                    format!("error: unknown tool \"{}\".", call.function.name)
                } else {
                    format!(
                        "error: unknown tool \"{}\". Known: {}",
                        call.function.name,
                        known.join(", ")
                    )
                }
            }
        }
    }


    pub fn push_context(&self, message: Message) -> String {
        let id = new_ctx_id();
        self.context_window.lock().unwrap().push(ContextRow {
            id: id.clone(),
            visible: true,
            message,
        });
        id
    }

    pub fn context_snapshot(&self) -> Vec<ContextRow> {
        self.context_window.lock().unwrap().clone()
    }

    pub fn clear_context(&self) {
        self.context_window.lock().unwrap().clear();
    }

    pub fn context_len(&self) -> usize {
        self.context_window.lock().unwrap().len()
    }

    pub fn messages_for_provider(&self) -> Vec<Message> {
        let mut out: Vec<Message> = Vec::new();
        if let Some(sp) = &self.system_prompt {
            if !sp.is_empty() {
                out.push(Message::system(sp.clone()));
            }
        }
        let rows = self.context_window.lock().unwrap();
        for row in rows.iter() {
            if !row.visible {
                continue;
            }
            let role = row.message.role.as_str();
            if role == "system" || role == "reasoning" {
                continue;
            }
            let msg = row.message.clone();
            if is_tool_call_only(&msg) {
                if let Some(prev) = out.last_mut() {
                    if is_tool_call_only(prev) {
                        let mut merged = prev.tool_calls.clone().unwrap_or_default();
                        merged.extend(msg.tool_calls.clone().unwrap_or_default());
                        prev.tool_calls = Some(merged);
                        continue;
                    }
                }
            }
            out.push(msg);
        }
        out
    }

    fn filtered_messages(&self, messages: Vec<Message>) -> Vec<Message> {
        let filtered = match &self.message_filter {
            Some(filter) => messages.into_iter().map(|m| filter(m)).collect(),
            None => messages,
        };
        if self.endpoint_quirks.as_ref().and_then(|q| q.tool_images) == Some(false) {
            ferry_tool_images(filtered)
        } else {
            filtered
        }
    }

    pub async fn run(&self, prompt: &str) -> Result<String, AgentError> {
        let mut ev = Self::noop_events;
        self.run_inner(Message::user(prompt), false, &mut ev).await
    }

    pub fn noop_events(_e: TurnEvent<'_>) {}

    pub async fn run_stream(
        &self,
        prompt: &str,
        on_delta: &mut dyn FnMut(&str, Channel),
    ) -> Result<String, AgentError> {
        let mut ev = |e: TurnEvent<'_>| {
            if let TurnEvent::Delta { text, channel } = e {
                on_delta(text, channel);
            }
        };
        self.run_inner(Message::user(prompt), true, &mut ev).await
    }

    pub async fn run_events(
        &self,
        prompt: &str,
        stream: bool,
        on_event: &mut dyn FnMut(TurnEvent<'_>),
    ) -> Result<String, AgentError> {
        self.run_inner(Message::user(prompt), stream, on_event).await
    }

    pub async fn run_message(
        &self,
        user: Message,
        stream: bool,
        on_event: &mut dyn FnMut(TurnEvent<'_>),
    ) -> Result<String, AgentError> {
        self.run_inner(user, stream, on_event).await
    }

    async fn run_inner(
        &self,
        user: Message,
        want_stream: bool,
        on_event: &mut dyn FnMut(TurnEvent<'_>),
    ) -> Result<String, AgentError> {
        let streaming = want_stream && self.may_stream(true);
        let retain = self.retain_history;

        let _permit: std::sync::Arc<crate::queue::Permit> = match &self.slot {
            Some(held) if held.spec() == self.bound_spec => held.clone(),
            _ => {
                let st = crate::queue::stats(&self.bound_spec);
                if st.held >= st.limit || st.waiting > 0 {
                    on_event(TurnEvent::Queued {
                        spec: &self.bound_spec,
                        position: st.waiting + 1,
                    });
                }
                std::sync::Arc::new(crate::queue::acquire(&self.bound_spec).await)
            }
        };

        let mut oneshot: Vec<Message> = Vec::new();
        if retain {
            self.push_context(user);
        } else {
            if let Some(sp) = &self.system_prompt {
                oneshot.push(Message::system(sp.clone()));
            }
            oneshot.push(user);
        }

        for _turn in 0..self.max_turns {
            let messages = if retain {
                self.messages_for_provider()
            } else {
                oneshot.clone()
            };
            let messages = self.filtered_messages(messages);
            let req = self.build_request(messages);
            let result = if streaming {
                let mut delta = |text: &str, channel: Channel| {
                    on_event(TurnEvent::Delta { text, channel });
                };
                self.client.inference_stream(&req, &mut delta).await?
            } else {
                self.client.inference(&req).await?
            };
            if let Some(u) = &result.usage {
                *self.last_usage.lock().unwrap() = Some(u.clone());
            }
            *self.last_finish_reason.lock().unwrap() =
                result.choices.first().and_then(|c| c.finish_reason.clone());

            let calls: Vec<ToolCall> = result
                .choices
                .iter()
                .filter_map(|c| c.message.tool_calls.clone())
                .flatten()
                .collect();

            if calls.is_empty() {
                if retain {
                    if let Some(first) = result.choices.first() {
                        let m = &first.message;
                        self.push_context(Message {
                            role: "assistant".into(),
                            content: Some(
                                m.content.clone().unwrap_or(Value::String(String::new())),
                            ),
                            tool_calls: m.tool_calls.clone(),
                            tool_call_id: None,
                            reasoning_content: None,
                        });
                    }
                }
                return Ok(result
                    .choices
                    .iter()
                    .rev()
                    .find_map(|c| {
                        c.message
                            .content
                            .as_ref()
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_default());
            }

            let reasoning = result
                .choices
                .first()
                .and_then(|c| c.message.reasoning_content.clone())
                .filter(|r| !r.trim().is_empty());

            for (i, call) in calls.iter().enumerate() {
                let row = Message {
                    role: "assistant".into(),
                    content: Some(Value::String(String::new())),
                    tool_calls: Some(vec![call.clone()]),
                    tool_call_id: None,
                    reasoning_content: if i == 0 { reasoning.clone() } else { None },
                };
                if retain {
                    self.push_context(row);
                } else {
                    oneshot.push(row);
                }
            }

            for call in &calls {
                let args: Value = serde_json::from_str(&call.function.arguments)
                    .unwrap_or_else(|_| json!({}));
                on_event(TurnEvent::ToolCall {
                    id: &call.id,
                    name: &call.function.name,
                    args: &args,
                });
            }

            let results = self.run_tools(&calls).await;
            for (call, content) in calls.iter().zip(results.iter()) {
                on_event(TurnEvent::ToolResult {
                    id: &call.id,
                    name: &call.function.name,
                    text: content,
                });
            }
            for (call, content) in calls.iter().zip(results) {
                let msg = Message::tool_result(call.id.clone(), content);
                if retain {
                    self.push_context(msg);
                } else {
                    oneshot.push(msg);
                }
            }
            if calls.iter().any(|c| self.tools.get(&c.function.name).is_some_and(|t| t.ends_turn)) {
                return Ok(String::new());
            }
        }
        Err(AgentError::MaxTurns(format!(
            "agent exceeded max_turns={} without a final answer",
            self.max_turns
        )))
    }

    pub fn switch(
        &self,
        domain: &dyn Domain,
        input: &Value,
        handle: tokio::runtime::Handle,
    ) -> Result<Outcome, AgentError> {
        let mut decider = self.decider(handle)?;
        Ok(switch::run_switch(
            domain,
            input,
            Mode::Run(decider.as_mut()),
            self.decision_spec.as_deref(),
            0.5,
        )?)
    }

    pub fn decider(&self, handle: tokio::runtime::Handle) -> Result<Box<dyn Decider>, AgentError> {
        if let Some(model) = &self.decision_llm {
            return Ok(Box::new(LlmDecider::new(model.clone(), handle, self.decision_gateway.clone())));
        }
        let client = self.decision_client.clone().ok_or_else(|| {
            AgentError::NoDecisionModel(
                "this agent has no decision model — set decision_model on Factory \
                 (e.g. \"systemone:default\", or a completion model with decision_via: Llm)."
                    .into(),
            )
        })?;
        let model = self
            .decision_upstream
            .clone()
            .or_else(|| self.decision_model.clone())
            .unwrap_or_default();
        Ok(Box::new(SystemOneDecider::new(client, model, handle)))
    }

    pub fn decide(&self, state: &Value, questions: &Value, handle: tokio::runtime::Handle) -> Result<Value, AgentError> {
        let mut decider = self.decider(handle)?;
        Ok(decider.decide(state, questions)?.answers)
    }

    pub fn replay(
        &self,
        domain: &dyn Domain,
        trace_jsonl: &str,
    ) -> Result<Outcome, AgentError> {
        let rows = switch::parse_trace(trace_jsonl)?;
        Ok(switch::run_switch(
            domain,
            &Value::Null,
            Mode::Replay(rows),
            self.decision_spec.as_deref(),
            0.5,
        )?)
    }

    pub fn fork(
        &self,
        domain: &dyn Domain,
        trace_jsonl: &str,
        steps: usize,
        handle: tokio::runtime::Handle,
    ) -> Result<Outcome, AgentError> {
        let rows = switch::parse_trace(trace_jsonl)?;
        let mut decider = self.decider(handle)?;
        Ok(switch::run_switch(
            domain,
            &Value::Null,
            Mode::Fork {
                trace: rows,
                steps,
                decider: decider.as_mut(),
            },
            self.decision_spec.as_deref(),
            0.5,
        )?)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum DecisionVia {
    #[default]
    SystemOne,
    Llm,
}

impl DecisionVia {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "systemone" | "system-one" | "jevlike" | "" => Some(DecisionVia::SystemOne),
            "llm" | "completion" => Some(DecisionVia::Llm),
            _ => None,
        }
    }
}

pub struct LlmDecider {
    model: String,
    handle: tokio::runtime::Handle,
    gateway: Gateway,
}

impl LlmDecider {
    pub fn new(model: String, handle: tokio::runtime::Handle, gateway: Gateway) -> Self {
        LlmDecider { model, handle, gateway }
    }

    fn prompt(state: &Value, questions: &Value) -> String {
        let mut out = String::from("## State\n");
        out.push_str(&match state {
            Value::String(s) => s.clone(),
            other => serde_json::to_string_pretty(other).unwrap_or_default(),
        });
        out.push_str("\n\n## Questions\n");
        if let Some(map) = questions.as_object() {
            for (name, q) in map {
                let kind = q.get("type").and_then(Value::as_str).unwrap_or("choice");
                let instructions = q.get("instructions").and_then(Value::as_str).unwrap_or_default();
                out.push_str(&format!("- `{name}` ({kind}): {instructions}\n"));
                if let Some(criteria) = q.get("criteria").and_then(Value::as_object) {
                    for (key, text) in criteria {
                        out.push_str(&format!("  - `{key}`: {}\n", text.as_str().unwrap_or_default()));
                    }
                }
                if let Some(levels) = q.get("levels").and_then(Value::as_array) {
                    let names: Vec<&str> = levels.iter().filter_map(Value::as_str).collect();
                    out.push_str(&format!("  levels, lowest first: {}\n", names.join(", ")));
                }
            }
        }
        out.push_str(
            "\nAnswer every question. Reply with one JSON object and nothing else, keyed by question name: \
             a choice question as {\"choice\": \"<option key>\"}, a noul (yes/no) question as {\"noul\": true or false}, \
             a score question as {\"score\": <level index, 0 = lowest>}.",
        );
        out
    }

    fn parse(reply: &str, questions: &Value) -> Result<Value, SwitchError> {
        let start = reply.find('{').ok_or_else(|| SwitchError::Protocol(format!("the decision model replied without JSON: {reply}")))?;
        let end = reply.rfind('}').ok_or_else(|| SwitchError::Protocol("unterminated JSON".into()))?;
        let raw: Value = serde_json::from_str(&reply[start..=end]).map_err(|e| SwitchError::Protocol(format!("bad JSON from the decision model: {e}")))?;
        let mut answers = serde_json::Map::new();
        let single = questions.as_object().map(|m| m.len() == 1).unwrap_or(false);
        for (name, q) in questions.as_object().into_iter().flatten() {
            let got = match raw.get(name) {
                Some(v) if !v.is_null() => v.clone(),
                _ if single => raw.clone(),
                _ => Value::Null,
            };
            let kind = q.get("type").and_then(Value::as_str).unwrap_or("choice");
            let answer = match kind {
                "noul" | "bool" | "boolean" => {
                    let v = got.get("noul").cloned().unwrap_or(got.clone());
                    let p = v.as_bool().map(|b| if b { 1.0 } else { 0.0 }).or_else(|| v.as_f64()).unwrap_or(0.0);
                    json!({ "noul": p })
                }
                "score" => json!({ "score": got.get("score").and_then(Value::as_f64).or_else(|| got.as_f64()).unwrap_or(0.0), "confidence": 1.0 }),
                _ => {
                    let key = got.get("choice").and_then(Value::as_str).or_else(|| got.as_str()).unwrap_or_default().trim_matches('`').to_string();
                    let known = q.get("criteria").and_then(Value::as_object).map(|c| c.contains_key(&key)).unwrap_or(true);
                    if key.is_empty() || !known {
                        return Err(SwitchError::Protocol(format!("the decision model gave no valid option for `{name}`: {got}")));
                    }
                    json!({ "choice": key, "confidence": 1.0, "probabilities": { key.clone(): 1.0 } })
                }
            };
            answers.insert(name.clone(), answer);
        }
        Ok(Value::Object(answers))
    }
}

impl Decider for LlmDecider {
    fn decide(&mut self, state: &Value, questions: &Value) -> Result<switch::Decided, SwitchError> {
        let agent = Agent::factory(Factory {
            model: Some(self.model.clone()),
            system_prompt: Some("You are a decision function. You read a state and answer questions about it with JSON only.".into()),
            retain_history: Some(false),
            proxy: self.gateway.proxy.clone(),
            api_key: self.gateway.api_key.clone(),
            ca_file: self.gateway.ca_file.clone(),
            headers: self.gateway.headers.clone(),
            ..Default::default()
        })
        .map_err(|e| SwitchError::Transport(e.to_string()))?;
        let prompt = Self::prompt(state, questions);
        let reply = self.handle.block_on(agent.run(&prompt)).map_err(|e| SwitchError::Transport(e.to_string()))?;
        let usage = agent.last_usage.lock().unwrap().clone().unwrap_or_default();
        Ok(switch::Decided {
            answers: Self::parse(&reply, questions)?,
            usage: switch::Usage {
                input_tokens: usage.prompt_tokens.unwrap_or(0),
                output_tokens: usage.completion_tokens.unwrap_or(0),
                requests: 1,
            },
        })
    }
}

pub use crate::switch::Ended as SwitchEnded;
pub use crate::switch::{pick, Opt, Question};

#[allow(unused_imports)]
use Answer as _AnswerUsed;
#[allow(unused_imports)]
use Ended as _EndedUsed;
