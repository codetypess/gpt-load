package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gpt-load/internal/accessquota"
	"gpt-load/internal/pricing"
	"gpt-load/internal/state"
	"gpt-load/internal/usage"
)

func TestHandlerFreezesPriceMultipliersAndAccountsTheSameEstimate(t *testing.T) {
	for _, test := range []struct {
		name       string
		stream     bool
		model      string
		multiplier string
		schema     int
		want       int64
	}{
		{"ordinary", false, "gpt-4o", "", 7, 4},
		{"stream", true, "gpt-4o", "", 7, 4},
		{"discounted alias", false, "discounted", "0.75", 8, 3},
		{"free alias stream", true, "free", "0", 8, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			forwarder := &scriptedForwarder{results: []UpstreamResult{{
				StatusCode: http.StatusOK, Header: make(http.Header), RequestWritten: true,
				Body:  []byte(`{"ok":true}`),
				Usage: usage.Result{State: usage.StateComplete, Tokens: usage.Tokens{UncachedInput: 1, Output: 1}},
			}}}
			if test.stream {
				forwarder.results[0].Committed = true
				forwarder.results[0].Stream = StreamObservation{EndReason: StreamEndCleanEOF}
				forwarder.streamResults = forwarder.results
			}
			sink := &recordingRequestLogSink{}
			engine, handler, manager, _ := newRequestLogHandlerTestRuntime(
				t, forwarder, &recordingAccessKeyRPMLimiter{}, sink, "sk-first",
			)
			runtime := accessquota.NewRuntime()
			rules := []accessquota.Rule{{ID: 901, Revision: 1, Kind: accessquota.KindTotal, LimitNanoUSD: 10_000_000}}
			if err := runtime.Reconcile(map[uint][]accessquota.Rule{1: rules}); err != nil {
				t.Fatal(err)
			}
			handler.accessQuota = runtime
			table, err := pricing.NewTable([]pricing.Rule{{
				Identity: pricing.Identity{ChannelID: "openai", ModelID: "gpt-4o"},
				Prices: pricing.Prices{
					Input:  pricing.Price{NanoUSDPerMillion: 600_000, Set: true},
					Output: pricing.Price{NanoUSDPerMillion: 600_000, Set: true},
				},
			}})
			if err != nil {
				t.Fatal(err)
			}
			handler.priceTables = &mutableGatewayPriceTableProvider{table: table}
			input := gatewayAccessQuotaCompileInput(handler, rules)
			input.Groups[0].Models = append(input.Groups[0].Models,
				state.ModelConfig{ID: "gpt-4o", Alias: "discounted", PriceMultiplier: new(pricing.PriceMultiplier(750_000))},
				state.ModelConfig{ID: "gpt-4o", Alias: "free", PriceMultiplier: new(pricing.PriceMultiplier(0))},
			)
			setGatewayPriceMultipliers(t, &input, "2", "1")
			if _, err := manager.Publish(input); err != nil {
				t.Fatal(err)
			}
			forwarder.onCall = func(int) {
				for i := range input.Groups[0].Models {
					input.Groups[0].Models[i].PriceMultiplier = new(pricing.PriceMultiplier(5_000_000))
				}
				setGatewayPriceMultipliers(t, &input, "7", "9")
				if _, err := manager.Publish(input); err != nil {
					t.Fatal(err)
				}
			}
			forwarder.onStreamCall = func(index int, _ http.ResponseWriter) { forwarder.onCall(index) }
			body, err := json.Marshal(map[string]any{"model": test.model, "stream": test.stream})
			if err != nil {
				t.Fatal(err)
			}
			request := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
			request.Header.Set("Authorization", "Bearer gl-client")
			response := httptest.NewRecorder()
			engine.ServeHTTP(response, request)
			if response.Code != http.StatusOK {
				t.Fatalf("response = %d %s", response.Code, response.Body.String())
			}
			events := sink.snapshot()
			if len(events) != 1 || events[0].Usage.Pricing.EstimatedCostNanoUSD != test.want {
				t.Fatalf("frozen multiplier estimate = %#v, want original base 2 adjusted to %d", events, test.want)
			}
			var receipt struct {
				SchemaVersion    int    `json:"schema_version"`
				BaseTotalNanoUSD *int64 `json:"base_total_nano_usd"`
				PriceMultipliers struct {
					Model     string `json:"model"`
					Group     string `json:"group"`
					AccessKey string `json:"access_key"`
				} `json:"price_multipliers"`
			}
			if err := json.Unmarshal([]byte(events[0].Usage.Pricing.ReceiptJSON), &receipt); err != nil {
				t.Fatal(err)
			}
			if receipt.SchemaVersion != test.schema || receipt.PriceMultipliers.Model != test.multiplier ||
				receipt.PriceMultipliers.Group != "2" || receipt.PriceMultipliers.AccessKey != "1" || receipt.BaseTotalNanoUSD == nil || *receipt.BaseTotalNanoUSD != 2 {
				t.Fatalf("frozen receipt = %#v", receipt)
			}
			view := runtime.Snapshot(1, time.Now())
			if len(view.Rules) != 1 || view.Rules[0].UsedNanoUSD != test.want {
				t.Fatalf("quota = %#v, want the same adjusted estimate", view)
			}
		})
	}
}

func setGatewayPriceMultipliers(t *testing.T, input *state.CompileInput, group, accessKey string) {
	t.Helper()
	groupMultiplier, err := pricing.ParsePriceMultiplier(group)
	if err != nil {
		t.Fatal(err)
	}
	keyMultiplier, err := pricing.ParsePriceMultiplier(accessKey)
	if err != nil {
		t.Fatal(err)
	}
	input.Groups[0].PriceMultiplier = &groupMultiplier
	input.AccessKeys[0].PriceMultiplier = &keyMultiplier
}

func TestHandlerCrossGroupRetryUsesFinalUsageGroupMultiplier(t *testing.T) {
	forwarder := &scriptedForwarder{results: []UpstreamResult{
		{
			StatusCode: http.StatusTooManyRequests, Header: make(http.Header), RequestWritten: true,
			Body:               []byte(`{"error":{"type":"rate_limit_error"}}`),
			ClassificationBody: []byte(`{"error":{"type":"rate_limit_error"}}`),
			Usage:              usage.Result{State: usage.StateComplete, Tokens: usage.Tokens{UncachedInput: 1_000_000}},
		},
		{
			StatusCode: http.StatusOK, Header: make(http.Header), Body: []byte(`{"ok":true}`), RequestWritten: true,
			Usage: usage.Result{State: usage.StateComplete, Tokens: usage.Tokens{UncachedInput: 1000}},
		},
	}}
	sink := &recordingRequestLogSink{}
	engine, handler, manager, registry := newRequestLogHandlerTestRuntime(
		t, forwarder, &recordingAccessKeyRPMLimiter{}, sink, "sk-first", "sk-second",
	)
	entries, err := registry.SnapshotGroupCredentialEntriesExact(1, []uint{1, 2})
	if err != nil {
		t.Fatal(err)
	}
	entries[1].GroupID = 2
	if err := registry.ReplaceCredentials(entries); err != nil {
		t.Fatal(err)
	}
	input := gatewayAccessQuotaCompileInput(handler, nil)
	setGatewayPriceMultipliers(t, &input, "7", "1.5")
	second := input.Groups[0]
	second.ID, second.Name = 2, "second"
	input.Groups[0].Models[0].PriceMultiplier = new(pricing.PriceMultiplier(4_000_000))
	second.Models = []state.ModelConfig{{ID: "gpt-4o", PriceMultiplier: new(pricing.PriceMultiplier(500_000))}}
	secondMultiplier := pricing.PriceMultiplier(800_000)
	second.PriceMultiplier = &secondMultiplier
	input.Groups = append(input.Groups, second)
	input.Credentials = append(input.Credentials, state.CredentialConfig{
		ID: 2, GroupID: 2, Version: 1, IdentityGeneration: 2, Fingerprint: "credential-2", Status: state.CredentialStatusActive,
	})
	if _, err := manager.Publish(input); err != nil {
		t.Fatal(err)
	}

	handler.priceTables = &mutableGatewayPriceTableProvider{table: mustGatewayPriceTable(t, 2_000_000_000, true)}
	request := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o"}`))
	request.Header.Set("Authorization", "Bearer gl-client")
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request)
	events := sink.snapshot()
	if response.Code != http.StatusOK || len(events) != 1 || len(events[0].Attempts) != 2 ||
		events[0].Usage.GroupID != 2 || events[0].Usage.AttemptSequence != 2 || events[0].Usage.Pricing.EstimatedCostNanoUSD != 1_200_000 {
		t.Fatalf("retry response = %d; events = %#v", response.Code, events)
	}
}
