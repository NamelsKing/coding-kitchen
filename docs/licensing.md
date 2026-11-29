# Licensing and external tools

Coding Kitchen is free and licensed under the [MIT License](../LICENSE).
Its license covers this project's code; it does not relicense Docker, coding
agents, model services or other dependencies.

## Docker

Docker tools are installed separately. Coding Kitchen does not bundle Docker
Desktop, Docker Engine or the `sbx` executable in its npm package.

- **Docker Sandboxes (`sbx`):** Docker states that the CLI and local sandbox
  compute are free, including commercial and professional use. Cloud compute
  and organization-governance features have separate paid terms. Kitchen uses
  local sandboxes.
- **Docker Engine:** the open-source engine is Apache-2.0 licensed. Kitchen
  needs a Docker-compatible engine to build its runtime image locally.
- **Docker Desktop:** optional as a way to provide that engine. Desktop has its
  own free-use eligibility and paid-subscription rules; an MIT application does
  not exempt its users from those rules. Sandboxes itself does not require
  Desktop.

## Coding agents and runtime dependencies

Each cook uses their own supported agent sign-in. Provider subscriptions, usage
charges and service terms remain separate from Coding Kitchen. The project does
not charge for coordination or include model usage.

The runtime image is built locally from the supplied Dockerfile. Its OS, Node.js
and coding-agent packages retain their respective licenses and notices, as do
the package's npm dependencies. MIT does not make every dependency MIT licensed
or every external service free.

Official references, checked 29 November 2026:

- [MIT License](https://opensource.org/license/mit)
- [Docker Sandboxes pricing and commercial-use FAQ](https://docs.docker.com/ai/sandboxes/faq/#is-docker-sandboxes-free-can-i-use-it-commercially)
- [Docker Sandboxes installation and prerequisites](https://docs.docker.com/ai/sandboxes/install/)
- [Docker Engine licensing](https://docs.docker.com/engine/#licensing)
- [Docker Desktop license agreement](https://docs.docker.com/subscription-billing/desktop-license/)
