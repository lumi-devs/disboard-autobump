FROM docker.io/library/rust:1-alpine AS builder
WORKDIR /src

RUN apk add --no-cache musl-dev ca-certificates cmake make perl pkgconf \
    && mkdir -m 1777 /tmp_root \
    && mkdir /data_root

COPY Cargo.toml Cargo.lock* ./
COPY src ./src

RUN cargo build --release --locked || cargo build --release

FROM scratch

COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder --chown=65532:65532 /tmp_root /tmp
COPY --from=builder --chown=65532:65532 /data_root /data
COPY --from=builder /src/target/release/disboard-autobump /autobump

USER 65532:65532
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/autobump", "--healthcheck"]

ENTRYPOINT ["/autobump"]
