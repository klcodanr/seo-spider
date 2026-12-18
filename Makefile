
build:
	npm run lint
	npm run format:check
	npm run test
	npm run docs
	npm ci

install: build
	npm link
