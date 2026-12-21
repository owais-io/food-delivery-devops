FROM golang:1.26 AS builder

WORKDIR /app

COPY go.mod go.sum ./

RUN go mod download

COPY . .

RUN CGO_ENABLED=0 go build -o /app/server .

FROM gcr.io/distroless/static-debian13:nonroot

COPY --from=builder /app/server /server

EXPOSE 8000

ENTRYPOINT ["/server"]
