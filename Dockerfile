FROM rust:1.95.0-bookworm AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked --bin software-factory --bin issue-dispatch

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates gh \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build --chmod=0555 /app/target/release/software-factory /usr/local/bin/software-factory
COPY --from=build --chmod=0555 /app/target/release/issue-dispatch /usr/local/bin/issue-dispatch
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/software-factory"]
