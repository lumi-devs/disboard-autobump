FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.24-alpine AS builder
WORKDIR /src

RUN apk add --no-cache ca-certificates && mkdir -m 1777 /tmp_root

COPY go.mod go.sum ./
RUN go mod download

COPY cmd ./cmd
COPY internal ./internal

ARG TARGETOS TARGETARCH
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-amd64} \
    go build -trimpath -ldflags="-s -w" -o /autobump ./cmd/autobump

FROM scratch

COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder --chown=65532:65532 /tmp_root /tmp
COPY --from=builder /autobump /autobump

USER 65532:65532

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/autobump", "-healthcheck"]

ENTRYPOINT ["/autobump"]
