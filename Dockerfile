FROM docker.io/library/rust:1-alpine AS builder
WORKDIR /src

RUN apk add --no-cache musl-dev ca-certificates && mkdir -m 1777 /tmp_root

COPY Cargo.toml Cargo.lock* ./
COPY src ./src

RUN cargo build --release --locked 2>/dev/null || cargo build --release

FROM scratch

COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder --chown=65532:65532 /tmp_root /tmp
COPY --from=builder /src/target/release/disboard-autobump /autobump

USER 65532:65532

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/autobump", "--healthcheck"]

ENTRYPOINT ["/autobump"]
