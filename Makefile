.PHONY: install test coverage lint eval loadtest results tf-validate dev

install:
	cd backend && npm ci

test:
	cd backend && npm test

coverage:
	cd backend && npm run coverage

lint:
	cd backend && npm run lint

# Offline eval (intent P/R, latency, booking success, fast-path share) -> results/ + README block
eval:
	cd backend && npm run eval

# WebSocket concurrency load test at/above the 20-call limit -> results/ + README block
loadtest:
	cd backend && npm run loadtest

results: eval loadtest

tf-validate:
	cd infra && terraform init -backend=false -input=false && terraform validate

dev:
	cd backend && npm run dev
