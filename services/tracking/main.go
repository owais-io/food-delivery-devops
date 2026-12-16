// Tracking: creates a delivery for every food order and parcel, then moves it
// through placed -> picked_up -> on_the_way -> delivered on a timer
// (a simulated courier), announcing each step on RabbitMQ.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	amqp "github.com/rabbitmq/amqp091-go"
)

const exchange = "events"
const queueName = "tracking"

const schema = `
CREATE TABLE IF NOT EXISTS deliveries (
	id         SERIAL PRIMARY KEY,
	kind       TEXT NOT NULL,
	ref_id     INT NOT NULL,
	user_id    INT NOT NULL,
	status     TEXT NOT NULL DEFAULT 'placed',
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	UNIQUE (kind, ref_id)
)`

var updates = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "delivery_updates_total", Help: "Delivery status changes.",
}, []string{"kind", "status"})

var brokerReady atomic.Bool

type event struct {
	ID     string `json:"id"`
	Type   string `json:"type"`
	Kind   string `json:"kind"`
	RefID  int    `json:"refId"`
	UserID int    `json:"userId"`
}

type delivery struct {
	ID        int       `json:"id"`
	Kind      string    `json:"kind"`
	RefID     int       `json:"refId"`
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func mustEnv(name string) string {
	v := os.Getenv(name)
	if v == "" {
		slog.Error("missing environment variable", "name", name)
		os.Exit(1)
	}
	return v
}

// createTables waits for the database. The lock stops two replicas that start
// together from creating the same table at once.
func createTables(ctx context.Context, db *pgxpool.Pool) error {
	for {
		err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(1)"); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, schema)
			return err
		})
		if err == nil {
			return nil
		}
		slog.Warn("waiting for database", "error", err.Error())
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

func publish(ctx context.Context, ch *amqp.Channel, e event) error {
	body, err := json.Marshal(e)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	confirm, err := ch.PublishWithDeferredConfirmWithContext(ctx, exchange, e.Type, false, false,
		amqp.Publishing{ContentType: "application/json", DeliveryMode: amqp.Persistent, Body: body})
	if err != nil {
		return err
	}
	acked, err := confirm.WaitContext(ctx)
	if err == nil && !acked {
		err = errors.New("broker rejected message")
	}
	return err
}

// advance moves every due delivery one step. The status change is committed
// only after its event is published. It is safe to run in several replicas.
func advance(ctx context.Context, db *pgxpool.Pool, ch *amqp.Channel, step time.Duration) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			UPDATE deliveries SET updated_at = now(), status = CASE status
				WHEN 'placed' THEN 'picked_up'
				WHEN 'picked_up' THEN 'on_the_way'
				ELSE 'delivered' END
			WHERE status <> 'delivered' AND updated_at <= now() - make_interval(secs => $1)
			RETURNING id, kind, ref_id, user_id, status`, step.Seconds())
		if err != nil {
			return err
		}
		type change struct {
			ID, RefID, UserID int
			Kind, Status      string
		}
		changes, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (c change, err error) {
			err = r.Scan(&c.ID, &c.Kind, &c.RefID, &c.UserID, &c.Status)
			return
		})
		if err != nil {
			return err
		}
		for _, c := range changes {
			e := event{ID: fmt.Sprintf("delivery-%d-%s", c.ID, c.Status), Type: "delivery." + c.Status,
				Kind: c.Kind, RefID: c.RefID, UserID: c.UserID}
			if err := publish(ctx, ch, e); err != nil {
				return err
			}
			updates.WithLabelValues(c.Kind, c.Status).Inc()
			slog.Info("delivery updated", "kind", c.Kind, "refId", c.RefID, "status", c.Status)
		}
		return nil
	})
}

// runBroker handles one RabbitMQ connection until it breaks or ctx ends.
func runBroker(ctx context.Context, url string, db *pgxpool.Pool, step time.Duration) error {
	conn, err := amqp.Dial(url)
	if err != nil {
		return err
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		return err
	}
	if err := ch.ExchangeDeclare(exchange, "topic", true, false, false, false, nil); err != nil {
		return err
	}
	if _, err := ch.QueueDeclare(queueName, true, false, false, false, nil); err != nil {
		return err
	}
	for _, key := range []string{"order.placed", "parcel.booked"} {
		if err := ch.QueueBind(queueName, key, exchange, false, nil); err != nil {
			return err
		}
	}
	if err := ch.Confirm(false); err != nil {
		return err
	}
	if err := ch.Qos(10, 0, false); err != nil {
		return err
	}
	messages, err := ch.Consume(queueName, "", false, false, false, false, nil)
	if err != nil {
		return err
	}
	brokerReady.Store(true)
	defer brokerReady.Store(false)
	slog.Info("connected to broker")

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case m, open := <-messages:
			if !open {
				return errors.New("broker connection lost")
			}
			var e event
			if err := json.Unmarshal(m.Body, &e); err != nil {
				slog.Error("dropping invalid message", "error", err.Error())
				m.Reject(false)
				continue
			}
			// The same message may arrive twice; the unique key ignores repeats.
			_, err := db.Exec(ctx, `INSERT INTO deliveries (kind, ref_id, user_id)
				VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, e.Kind, e.RefID, e.UserID)
			if err != nil {
				slog.Error("could not save delivery", "error", err.Error())
				time.Sleep(time.Second)
				m.Nack(false, true)
				continue
			}
			m.Ack(false)
		case <-ticker.C:
			if err := advance(ctx, db, ch, step); err != nil {
				slog.Error("could not advance deliveries", "error", err.Error())
			}
		}
	}
}

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "tracking"))
	port := os.Getenv("PORT")
	if port == "" {
		port = "8005"
	}
	step := 10 * time.Second
	if v := os.Getenv("STEP_SECONDS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			slog.Error("STEP_SECONDS must be a positive whole number", "value", v)
			os.Exit(1)
		}
		step = time.Duration(n) * time.Second
	}
	rabbitURL := mustEnv("RABBITMQ_URL")

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	db, err := pgxpool.New(ctx, mustEnv("DATABASE_URL"))
	if err != nil {
		slog.Error("invalid DATABASE_URL")
		os.Exit(1)
	}
	defer db.Close()
	if createTables(ctx, db) != nil {
		return // asked to stop while waiting
	}

	brokerDone := make(chan struct{})
	go func() {
		defer close(brokerDone)
		for ctx.Err() == nil {
			if err := runBroker(ctx, rabbitURL, db, step); err != nil {
				slog.Warn("broker unavailable, retrying", "error", err.Error())
				select {
				case <-ctx.Done():
				case <-time.After(2 * time.Second):
				}
			}
		}
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		pingCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if db.Ping(pingCtx) != nil || !brokerReady.Load() {
			http.Error(w, "not ready", http.StatusServiceUnavailable)
			return
		}
		w.Write([]byte("ok"))
	})
	mux.Handle("GET /metrics", promhttp.Handler())
	mux.HandleFunc("GET /deliveries", func(w http.ResponseWriter, r *http.Request) {
		user, err := strconv.Atoi(r.Header.Get("X-User-Id"))
		if err != nil {
			http.Error(w, `{"error":"login required"}`, http.StatusUnauthorized)
			return
		}
		rows, err := db.Query(r.Context(), `SELECT id, kind, ref_id, status, created_at, updated_at
			FROM deliveries WHERE user_id = $1 ORDER BY id DESC LIMIT 50`, user)
		list := []delivery{}
		if err == nil {
			list, err = pgx.CollectRows(rows, pgx.RowToStructByPos[delivery])
		}
		if err != nil {
			slog.Error("query failed", "error", err.Error())
			http.Error(w, `{"error":"internal error"}`, http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(list)
	})

	srv := &http.Server{Addr: ":" + port, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		slog.Info("listening", "port", port)
		if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			slog.Error("server failed", "error", err.Error())
			os.Exit(1)
		}
	}()
	<-ctx.Done()
	slog.Info("shutting down")
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	srv.Shutdown(shutdown)
	<-brokerDone
}
