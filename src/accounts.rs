use std::{
    collections::{BTreeMap, btree_map::Entry},
    fmt,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, anyhow, ensure};
use serde::{
    Deserialize, Deserializer,
    de::{Error, MapAccess, Visitor},
};
use tokio::io::AsyncReadExt;

use crate::{bridge::BridgeClient, config::valid_account};

const MAX_CONFIG_BYTES: usize = 128 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    default: String,
    #[serde(deserialize_with = "unique_accounts")]
    accounts: BTreeMap<String, Endpoint>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Endpoint {
    url: String,
    ca_file: PathBuf,
    cert_file: PathBuf,
    key_file: PathBuf,
}

impl Endpoint {
    fn bridge(&self) -> Result<BridgeClient> {
        ensure!(
            [&self.ca_file, &self.cert_file, &self.key_file]
                .iter()
                .all(|path| !path.as_os_str().is_empty()),
            "Codex account TLS paths must be nonempty"
        );
        BridgeClient::new(
            self.url.clone(),
            self.ca_file.clone(),
            self.cert_file.clone(),
            self.key_file.clone(),
        )
    }
}

fn unique_accounts<'de, D>(
    deserializer: D,
) -> std::result::Result<BTreeMap<String, Endpoint>, D::Error>
where
    D: Deserializer<'de>,
{
    struct AccountsVisitor;

    impl<'de> Visitor<'de> for AccountsVisitor {
        type Value = BTreeMap<String, Endpoint>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("an object with unique Codex account names")
        }

        fn visit_map<M: MapAccess<'de>>(
            self,
            mut rows: M,
        ) -> std::result::Result<Self::Value, M::Error> {
            let mut accounts = BTreeMap::new();
            while let Some((name, endpoint)) = rows.next_entry::<String, Endpoint>()? {
                match accounts.entry(name) {
                    Entry::Vacant(entry) => {
                        entry.insert(endpoint);
                    }
                    Entry::Occupied(_) => {
                        return Err(M::Error::custom("duplicate Codex account name"));
                    }
                }
            }
            Ok(accounts)
        }
    }

    deserializer.deserialize_map(AccountsVisitor)
}

impl Registry {
    fn parse(bytes: &[u8]) -> Result<Self> {
        let registry: Self = serde_json::from_slice(bytes)
            .map_err(|_| anyhow!("invalid Codex account configuration"))?;
        ensure!(
            valid_account(&registry.default) && registry.accounts.contains_key(&registry.default),
            "default Codex account must identify a configured account"
        );
        for (name, endpoint) in &registry.accounts {
            ensure!(valid_account(name), "invalid Codex account name");
            endpoint.bridge()?;
        }
        Ok(registry)
    }

    fn endpoint(&self, requested: Option<&str>) -> Result<&Endpoint> {
        let name = requested.unwrap_or(&self.default);
        ensure!(valid_account(name), "invalid requested Codex account name");
        self.accounts
            .get(name)
            .context("requested Codex account is not configured")
    }
}

pub async fn load_bridge(path: &Path, requested: Option<&str>) -> Result<BridgeClient> {
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await
        .context("cannot open Codex account configuration")?
        .take(MAX_CONFIG_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .context("cannot read Codex account configuration")?;
    ensure!(
        bytes.len() <= MAX_CONFIG_BYTES,
        "Codex account configuration exceeds the size limit"
    );
    Registry::parse(&bytes)?.endpoint(requested)?.bridge()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRIMARY: &str = r#"{"url":"https://primary.example.test","caFile":"ca.pem","certFile":"primary.pem","keyFile":"primary.key"}"#;
    const SECONDARY: &str = r#"{"url":"https://secondary.example.test/v1/review","caFile":"ca.pem","certFile":"secondary.pem","keyFile":"secondary.key"}"#;

    fn registry(default: &str, accounts: &str) -> String {
        format!(r#"{{"default":"{default}","accounts":{{{accounts}}}}}"#)
    }

    #[test]
    fn selects_exact_alias_and_defaults_only_when_unspecified() {
        let accounts = format!(r#""primary":{PRIMARY},"secondary":{SECONDARY}"#);
        let config = Registry::parse(registry("primary", &accounts).as_bytes()).unwrap();
        assert_eq!(
            config.endpoint(None).unwrap().cert_file,
            Path::new("primary.pem")
        );
        assert_eq!(
            config.endpoint(Some("secondary")).unwrap().cert_file,
            Path::new("secondary.pem")
        );
        assert!(config.endpoint(Some("unknown")).is_err());
        assert!(config.endpoint(Some("Primary")).is_err());
        assert!(Registry::parse(registry("unknown", &accounts).as_bytes()).is_err());
    }

    #[test]
    fn rejects_duplicate_noncanonical_and_invalid_account_endpoints() {
        let duplicates = format!(r#""primary":{PRIMARY},"primary":{SECONDARY}"#);
        assert!(Registry::parse(registry("primary", &duplicates).as_bytes()).is_err());
        let noncanonical = format!(r#""primary":{PRIMARY},"SECONDARY":{SECONDARY}"#);
        assert!(Registry::parse(registry("primary", &noncanonical).as_bytes()).is_err());
        let invalid = format!(
            r#""primary":{PRIMARY},"secondary":{}"#,
            SECONDARY.replace("https:", "http:")
        );
        assert!(Registry::parse(registry("primary", &invalid).as_bytes()).is_err());
        let extra = format!(
            r#""primary":{}"#,
            PRIMARY.replace(r#""caFile""#, r#""unexpected""#)
        );
        assert!(Registry::parse(registry("primary", &extra).as_bytes()).is_err());
    }

    #[tokio::test]
    async fn loads_a_bounded_file_and_rejects_unknown_requested_accounts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("accounts.json");
        let document = registry("primary", &format!(r#""primary":{PRIMARY}"#));
        tokio::fs::write(&path, &document).await.unwrap();
        assert!(load_bridge(&path, None).await.is_ok());
        assert!(load_bridge(&path, Some("unknown")).await.is_err());
        tokio::fs::write(&path, " ".repeat(MAX_CONFIG_BYTES + 1))
            .await
            .unwrap();
        assert!(load_bridge(&path, None).await.is_err());
    }
}
