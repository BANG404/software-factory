use anyhow::{Context, Result, ensure};
use software_factory::{
    bridge::BridgeClient,
    contracts::{Bridge, GitHub},
    github::GitHubClient,
    service::Factory,
    store::Store,
};
use std::{env, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};
use tokio::{net::TcpListener, task::JoinSet};
use tokio_util::sync::CancellationToken;

fn required(name: &str) -> Result<String> {
    env::var(name)
        .ok()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("missing {name}"))
}

async fn shutdown() {
    #[cfg(unix)]
    {
        if let Ok(mut terminate) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_target(false)
        .init();
    let role = env::var("SOFTWARE_FACTORY_ROLE").unwrap_or_else(|_| "all".into());
    ensure!(
        ["all", "api", "worker"].contains(&role.as_str()),
        "invalid SOFTWARE_FACTORY_ROLE"
    );
    let api = role != "worker";
    let worker = role != "api";
    let store = Store::connect(&required("SOFTWARE_FACTORY_DATABASE_URL")?).await?;
    store.initialize().await?;
    let github: Arc<dyn GitHub> = Arc::new(GitHubClient::new(
        required("SOFTWARE_FACTORY_GITHUB_APP_ID")?,
        PathBuf::from(required("SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE")?),
        required("SOFTWARE_FACTORY_GITHUB_BOT_LOGIN")?,
    )?);
    let account_file = if worker {
        env::var_os("SOFTWARE_FACTORY_BRIDGE_ACCOUNTS_FILE")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
    } else {
        None
    };
    let bridge: Option<Arc<dyn Bridge>> = if worker && account_file.is_none() {
        match env::var("SOFTWARE_FACTORY_BRIDGE_URL") {
            Ok(url) if !url.is_empty() => Some(Arc::new(BridgeClient::new(
                url,
                required("SOFTWARE_FACTORY_BRIDGE_CA_FILE")?.into(),
                required("SOFTWARE_FACTORY_BRIDGE_CERT_FILE")?.into(),
                required("SOFTWARE_FACTORY_BRIDGE_KEY_FILE")?.into(),
            )?)),
            _ => None,
        }
    } else {
        None
    };
    let mut factory = Factory::new(store, github, bridge);
    factory.bridge_accounts_file = account_file;
    if api {
        factory.webhook_secrets = required("SOFTWARE_FACTORY_WEBHOOK_SECRETS_FILE")?.into();
        factory.auth_file = required("SOFTWARE_FACTORY_AUTH_FILE")?.into();
    }
    let stop = CancellationToken::new();
    let mut services = JoinSet::new();
    if api {
        let config: PathBuf = required("SOFTWARE_FACTORY_CONFIG")?.into();
        let reload = factory.clone();
        let token = stop.clone();
        services.spawn(async move {
            reload.reload_loop(config, token).await;
            Ok(())
        });
    }
    if worker {
        let count: usize = env::var("SOFTWARE_FACTORY_WORKERS")
            .unwrap_or_else(|_| "2".into())
            .parse()?;
        ensure!(
            (1..=16).contains(&count),
            "SOFTWARE_FACTORY_WORKERS must be between 1 and 16"
        );
        for _ in 0..count {
            let (factory, token) = (factory.clone(), stop.clone());
            services.spawn(async move {
                factory.worker_loop(token).await;
                Ok(())
            });
        }
        let (scheduling, token) = (factory.clone(), stop.clone());
        services.spawn(async move {
            scheduling.schedule_loop(token).await;
            Ok(())
        });
        let (publisher, token) = (factory.clone(), stop.clone());
        services.spawn(async move {
            publisher.publish_loop(token).await;
            Ok(())
        });
    }
    let address: SocketAddr = env::var("SOFTWARE_FACTORY_LISTEN")
        .unwrap_or_else(|_| "127.0.0.1:8080".into())
        .parse()?;
    let listener = TcpListener::bind(address)
        .await
        .context("cannot bind service listener")?;
    let token = stop.clone();
    let router = factory.router(api);
    services.spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(token.cancelled_owned())
            .await
            .context("HTTP server failed")
    });
    tracing::info!(%address, %role, "software factory started");
    let result: Result<()> = tokio::select! {
        _ = shutdown() => Ok(()),
        first = services.join_next() => match first { Some(outcome) => outcome?, None => Ok(()) },
    };
    stop.cancel();
    if tokio::time::timeout(Duration::from_secs(50), async {
        while services.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        services.abort_all();
    }
    result
}
