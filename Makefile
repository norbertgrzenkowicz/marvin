.PHONY: build run check verify verify-devices verify-recovery verify-voice verify-ios verify-taste ios

BUNDLE ?= app.marvin.local
IOS_OUT ?= ios/DerivedData
CGO_ENABLED ?= $(shell go env CGO_ENABLED)
WHISPER_PREFIX ?= $(shell brew --prefix 2>/dev/null)

ifneq ($(and $(filter 1,$(CGO_ENABLED)),$(WHISPER_PREFIX)),)
WHISPER_LINKS := $(shell echo 'int main(void) { ggml_backend_load_all(); return (int)whisper_full_get_segment_no_speech_prob_from_state(0,0); }' | \
	$(CC) -I$(WHISPER_PREFIX)/include -L$(WHISPER_PREFIX)/lib -include ggml-backend.h -include whisper.h \
	-x c - -lwhisper -lggml -o /dev/null 2>/dev/null && echo yes)
ifeq ($(WHISPER_LINKS),yes)
export CGO_CPPFLAGS += -I$(WHISPER_PREFIX)/include
export CGO_LDFLAGS += -L$(WHISPER_PREFIX)/lib
GO_TAGS := -tags whisper
endif
endif

build:
	go build $(GO_TAGS) -o bin/marvin .

run: build
	MARVIN_WHISPER_MODEL="$${MARVIN_WHISPER_MODEL-$(or $(wildcard var/whisper/ggml-large-v3.bin),var/whisper/ggml-base.bin)}" ./bin/marvin

check:
	go vet $(GO_TAGS) ./...
	go test $(GO_TAGS) -race -count=1 ./...
	node --test --test-reporter=spec tests/*.test.mjs tests/*/*.test.mjs
	npm --prefix e2e run typecheck
	npm --prefix e2e run test:properties

verify: build
	node e2e/verify.mjs web

verify-devices: build
	node e2e/verify.mjs devices

verify-recovery: build
	node e2e/verify.mjs recovery

verify-voice: build
	node e2e/verify.mjs voice

verify-taste: build
	node e2e/verify.mjs taste

ios:
	mkdir -p bin
	swiftc -swift-version 6 ios/Marvin/Protocol.swift ios/Tests/Contract.swift -o bin/marvin-contract
	bin/marvin-contract
	xcodegen generate --spec ios/project.yml --project ios
	xcodebuild -quiet -project ios/Marvin.xcodeproj -scheme Marvin -destination 'generic/platform=iOS Simulator' -derivedDataPath $(IOS_OUT) PRODUCT_BUNDLE_IDENTIFIER=$(BUNDLE) build

verify-ios: build
	node e2e/verify.mjs ios
