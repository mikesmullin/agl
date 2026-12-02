use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;

use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub enum Yaml {
    Str(String),
    Int(i64),
    Bool(bool),
    Null,
    Map(BTreeMap<String, Yaml>),
    List(Vec<Yaml>),
}

impl Yaml {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Yaml::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Yaml::Int(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Yaml::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_map(&self) -> Option<&BTreeMap<String, Yaml>> {
        match self {
            Yaml::Map(m) => Some(m),
            _ => None,
        }
    }

    pub fn as_list(&self) -> Option<&Vec<Yaml>> {
        match self {
            Yaml::List(v) => Some(v),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&Yaml> {
        self.as_map().and_then(|m| m.get(key))
    }

    pub fn to_scalar_string(&self) -> Option<String> {
        match self {
            Yaml::Str(s) => Some(s.clone()),
            Yaml::Int(n) => Some(n.to_string()),
            Yaml::Bool(b) => Some(b.to_string()),
            Yaml::Null | Yaml::Map(_) | Yaml::List(_) => None,
        }
    }
}

fn from_yaml_value(v: serde_yaml::Value) -> Yaml {
    match v {
        serde_yaml::Value::Null => Yaml::Null,
        serde_yaml::Value::Bool(b) => Yaml::Bool(b),
        serde_yaml::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Yaml::Int(i)
            } else {
                Yaml::Str(n.to_string())
            }
        }
        serde_yaml::Value::String(s) => Yaml::Str(s),
        serde_yaml::Value::Sequence(items) => {
            Yaml::List(items.into_iter().map(from_yaml_value).collect())
        }
        serde_yaml::Value::Mapping(map) => {
            let mut out = BTreeMap::new();
            for (k, v) in map {
                let key = match &k {
                    serde_yaml::Value::String(s) => s.clone(),
                    serde_yaml::Value::Number(n) => n.to_string(),
                    serde_yaml::Value::Bool(b) => b.to_string(),
                    _ => continue,
                };
                out.insert(key, from_yaml_value(v));
            }
            Yaml::Map(out)
        }
        _ => Yaml::Null,
    }
}

pub fn parse_yaml(text: &str) -> Yaml {
    match serde_yaml::from_str::<serde_yaml::Value>(text) {
        Ok(v) => from_yaml_value(v),
        Err(_) => Yaml::Map(BTreeMap::new()),
    }
}


pub fn user_config_path() -> PathBuf {
    if let Ok(p) = env::var("AGL_CONFIG_PATH") {
        if !p.trim().is_empty() {
            return PathBuf::from(p.trim());
        }
    }
    let home = env::var("HOME").unwrap_or_default();
    PathBuf::from(home).join(".config").join("agl").join("config.yaml")
}

pub fn read_user_config() -> Yaml {
    match std::fs::read_to_string(user_config_path()) {
        Ok(text) => parse_yaml(&text),
        Err(_) => Yaml::Map(BTreeMap::new()),
    }
}

pub fn read_user_default_model() -> Option<String> {
    let cfg = read_user_config();
    let v = cfg.get("default_model")?.to_scalar_string()?;
    let s = v.trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct EndpointEntry {
    pub url: String,
    pub api_key: Option<String>,
    pub ca_file: Option<String>,
    pub tool_choice: Option<String>,
    pub stream: Option<bool>,
    pub decisions: Option<bool>,
    pub tool_images: Option<bool>,
}

pub fn read_user_endpoints() -> BTreeMap<String, EndpointEntry> {
    let cfg = read_user_config();
    let mut out = BTreeMap::new();
    let Some(eps) = cfg.get("endpoints").and_then(|e| e.as_map()) else {
        return out;
    };
    for (name, v) in eps {
        match v {
            Yaml::Str(url) => {
                out.insert(
                    name.clone(),
                    EndpointEntry {
                        url: url.clone(),
                        ..Default::default()
                    },
                );
            }
            Yaml::Map(m) => {
                let url = m
                    .get("url")
                    .and_then(|u| u.to_scalar_string())
                    .unwrap_or_default();
                out.insert(
                    name.clone(),
                    EndpointEntry {
                        url,
                        api_key: m.get("api_key").and_then(|v| v.to_scalar_string()),
                        ca_file: m.get("ca_file").and_then(|v| v.to_scalar_string()),
                        tool_choice: m.get("tool_choice").and_then(|v| v.to_scalar_string()),
                        stream: m.get("stream").and_then(|v| v.as_bool()),
                        decisions: m.get("decisions").and_then(|v| v.as_bool()),
                        tool_images: m.get("tool_images").and_then(|v| v.as_bool()),
                    },
                );
            }
            _ => {}
        }
    }
    out
}

pub fn read_env(name: &str) -> Option<String> {
    match env::var(name) {
        Ok(v) if !v.is_empty() => Some(v),
        _ => None,
    }
}

pub fn to_json(v: &Yaml) -> Value {
    match v {
        Yaml::Null => Value::Null,
        Yaml::Bool(b) => Value::Bool(*b),
        Yaml::Int(n) => Value::from(*n),
        Yaml::Str(s) => Value::String(s.clone()),
        Yaml::List(items) => Value::Array(items.iter().map(to_json).collect()),
        Yaml::Map(m) => {
            let mut out = serde_json::Map::new();
            for (k, v) in m {
                out.insert(k.clone(), to_json(v));
            }
            Value::Object(out)
        }
    }
}

fn resolve_api_key(v: Option<&Yaml>) -> Option<String> {
    let s = v.and_then(|v| v.to_scalar_string())?;
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(name) = s.strip_prefix('$') {
        return read_env(name);
    }
    Some(s.to_string())
}

#[derive(Debug, Clone, Default)]
pub struct ModelEntry {
    pub id: String,
    pub context_window: Option<u64>,
    pub api: Option<String>,
    pub base_url: Option<String>,
    pub compat: Option<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct ProviderEntry {
    pub name: String,
    pub base_url: Option<String>,
    pub api: Option<String>,
    pub api_key: Option<String>,
    pub ca_file: Option<String>,
    pub compat: Option<Value>,
    pub tool_choice: Option<String>,
    pub stream: Option<bool>,
    pub decisions: Option<bool>,
    pub tool_images: Option<bool>,
    pub models: Vec<ModelEntry>,
}

fn entry_quirks(m: &BTreeMap<String, Yaml>) -> (Option<String>, Option<bool>, Option<bool>, Option<bool>) {
    let q = m.get("quirks").and_then(|q| q.as_map());
    let get_str = |key: &str| {
        m.get(key)
            .and_then(|v| v.to_scalar_string())
            .or_else(|| q.and_then(|q| q.get(key)).and_then(|v| v.to_scalar_string()))
    };
    let get_bool = |key: &str| {
        m.get(key)
            .and_then(|v| v.as_bool())
            .or_else(|| q.and_then(|q| q.get(key)).and_then(|v| v.as_bool()))
    };
    (
        get_str("tool_choice"),
        get_bool("stream"),
        get_bool("decisions"),
        get_bool("tool_images"),
    )
}

pub fn read_user_providers() -> BTreeMap<String, ProviderEntry> {
    let cfg = read_user_config();
    let mut out = BTreeMap::new();
    let Some(map) = cfg.get("providers").and_then(|p| p.as_map()) else {
        return out;
    };
    for (name, v) in map {
        let Yaml::Map(m) = v else { continue };
        let (tool_choice, stream, decisions, tool_images) = entry_quirks(m);
        let mut models = Vec::new();
        if let Some(list) = m.get("models").and_then(|v| v.as_list()) {
            for item in list {
                let Yaml::Map(im) = item else { continue };
                let Some(id) = im.get("id").and_then(|v| v.to_scalar_string()) else {
                    continue;
                };
                let id = id.trim().to_string();
                if id.is_empty() {
                    continue;
                }
                models.push(ModelEntry {
                    id,
                    context_window: im
                        .get("contextWindow")
                        .or_else(|| im.get("context_window"))
                        .and_then(|v| v.as_i64())
                        .filter(|n| *n > 0)
                        .map(|n| n as u64),
                    api: im.get("api").and_then(|v| v.to_scalar_string()),
                    base_url: im
                        .get("baseUrl")
                        .or_else(|| im.get("base_url"))
                        .and_then(|v| v.to_scalar_string()),
                    compat: im.get("compat").map(to_json),
                });
            }
        }
        out.insert(
            name.clone(),
            ProviderEntry {
                name: m
                    .get("name")
                    .and_then(|v| v.to_scalar_string())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| name.clone()),
                base_url: m
                    .get("baseUrl")
                    .or_else(|| m.get("base_url"))
                    .and_then(|v| v.to_scalar_string()),
                api: m.get("api").and_then(|v| v.to_scalar_string()),
                api_key: resolve_api_key(m.get("apiKey").or_else(|| m.get("api_key"))),
                ca_file: m
                    .get("ca_file")
                    .or_else(|| m.get("caFile"))
                    .and_then(|v| v.to_scalar_string()),
                compat: m.get("compat").map(to_json),
                tool_choice,
                stream,
                decisions,
                tool_images,
                models,
            },
        );
    }
    out
}
