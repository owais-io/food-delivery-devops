// API gateway: the single entry point for the frontend.
// It checks the login token and forwards /api/<name> to the right service.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

var requests = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "http_requests_total", Help: "HTTP requests handled.",
}, []string{"method", "route", "status"})

var duration = promauto.NewHistogramVec(prometheus.HistogramOpts{
	Name: "http_request_duration_seconds", Help: "HTTP request duration.",
}, []string{"method", "route"})

func mustEnv(name string) string {
	v := os.Getenv(name)
	if v == "" {
		slog.Error("missing environment variable", "name", name)
		os.Exit(1)
	}
	return v
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func jsonError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	w.Write([]byte(`{"error":"` + msg + `"}`))
}

// userID returns the user id from a valid "Authorization: Bearer" token, or "".
func userID(r *http.Request, secret []byte) string {
	raw, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return ""
	}
	token, err := jwt.Parse(raw, func(*jwt.Token) (any, error) { return secret, nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	if err != nil {
		return ""
	}
	sub, err := token.Claims.GetSubject()
	if err != nil {
		return ""
	}
	return sub
}

func isPublic(r *http.Request) bool {
	switch r.URL.Path {
	case "/api/users/login", "/api/users/register":
		return true
	}
	return r.Method == http.MethodGet &&
		(r.URL.Path == "/api/restaurants" || strings.HasPrefix(r.URL.Path, "/api/restaurants/"))
}

func proxyTo(name, target string, secret []byte) http.Handler {
	u, err := url.Parse(target)
	if err != nil || u.Host == "" {
		slog.Error("invalid service URL", "service", name, "url", target)
		os.Exit(1)
	}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Path = strings.TrimPrefix(pr.Out.URL.Path, "/api")
			pr.Out.URL.RawPath = ""
			pr.SetURL(u)
			pr.SetXForwarded()
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			slog.Error("upstream failed", "service", name, "error", err.Error())
			jsonError(w, http.StatusBadGateway, name+" service is unavailable")
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}

		// Services trust X-User-Id, so never let a client set it.
		r.Header.Del("X-User-Id")
		id := userID(r, secret)
		if id != "" {
			r.Header.Set("X-User-Id", id)
		}
		if id == "" && !isPublic(r) {
			jsonError(rec, http.StatusUnauthorized, "login required")
		} else {
			proxy.ServeHTTP(rec, r)
		}

		elapsed := time.Since(start)
		requests.WithLabelValues(r.Method, name, strconv.Itoa(rec.status)).Inc()
		duration.WithLabelValues(r.Method, name).Observe(elapsed.Seconds())
		slog.Info("request", "method", r.Method, "path", r.URL.Path,
			"status", rec.status, "ms", elapsed.Milliseconds())
	})
}

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "gateway"))
	port := os.Getenv("PORT")
	if port == "" {
		port = "8000"
	}
	secret := []byte(mustEnv("JWT_SECRET"))

	mux := http.NewServeMux()
	ok := func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) }
	mux.HandleFunc("GET /healthz", ok)
	// The gateway has no database, and one broken service should not take
	// the whole gateway down, so ready simply means "running".
	mux.HandleFunc("GET /readyz", ok)
	mux.Handle("GET /metrics", promhttp.Handler())

	for path, env := range map[string]string{
		"users":         "USERS_URL",
		"restaurants":   "RESTAURANTS_URL",
		"orders":        "ORDERS_URL",
		"parcels":       "PARCELS_URL",
		"deliveries":    "TRACKING_URL",
		"notifications": "NOTIFICATIONS_URL",
	} {
		h := proxyTo(path, mustEnv(env), secret)
		mux.Handle("/api/"+path, h)
		mux.Handle("/api/"+path+"/", h)
	}

	srv := &http.Server{Addr: ":" + port, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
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
}
