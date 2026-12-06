FROM node:22-bookworm

# System + Python dependencies + fast code-search & inspection binaries (rg, fd, tree, sqlite3)
RUN apt-get update && apt-get install -y \
  git \
  curl \
  jq \
  ripgrep \
  fd-find \
  tree \
  sqlite3 \
  python3 \
  python3-venv \
  python3-pip \
  && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
  && rm -rf /var/lib/apt/lists/*

# GitHub CLI (ready for local -> GitHub switchover)
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
  | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
  && apt-get update && apt-get install -y gh \
  && rm -rf /var/lib/apt/lists/*

# Install Codex CLI, Claude Code CLI, ast-grep, and native Node pyright globally
# (Pre-baking pyright via npm eliminates the 15-25s runtime download pyright-python triggers per container)
RUN npm install -g @openai/codex @anthropic-ai/claude-code @ast-grep/cli pyright

# Install fast adversarial security & SAST binaries (gitleaks + opengrep)
RUN curl -fsSL https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz \
  | tar -xz -C /usr/local/bin gitleaks \
  && curl -fsSL https://github.com/opengrep/opengrep/releases/download/v2.1.0/opengrep_linux_x86 \
     -o /usr/local/bin/opengrep \
  && chmod +x /usr/local/bin/gitleaks /usr/local/bin/opengrep

# Pre-bake Python dev toolchain + repo requirements*.txt via uv, pre-compile bytecode before locking read-only
COPY requirements*.txt /tmp/repo-deps/
RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir --upgrade pip uv \
  && for f in /tmp/repo-deps/requirements*.txt; do \
       [ -f "$f" ] && /opt/venv/bin/uv pip install --python /opt/venv/bin/python -r "$f"; \
     done \
  && rm -rf /tmp/repo-deps /opt/venv/bin/pyright* \
  && /opt/venv/bin/python -m compileall -q /opt/venv

ENV PATH="/opt/venv/bin:$PATH"
ENV PYTHONPATH="/home/agent/workspace/src"
ENV MUTATION_WORKERS="4"
ENV RUFF_CACHE_DIR="/tmp/sandcastle-cache/ruff"
ENV HYPOTHESIS_STORAGE_DIRECTORY="/tmp/sandcastle-cache/hypothesis"

# Ensure both login shells (`bash -lc`) and non-login shells find /opt/venv tools (pyright uses global Node binary)
RUN for bin in python python3 pip uv ruff pytest lint-imports vulture diff-cover crosshair pre-commit; do \
      ln -sf "/opt/venv/bin/$bin" "/usr/local/bin/$bin"; \
    done \
  && echo 'export PATH="/opt/venv/bin:$PATH"' > /etc/profile.d/opt-venv.sh

# Build-args for UID/GID alignment (sandcastle docker build-image auto-passes host UID/GID on WSL2/Linux)
ARG AGENT_UID=1000
ARG AGENT_GID=1000

# Lock /opt/venv owned by root and strictly read-only so agents can execute referees, NEVER tamper with them
RUN groupmod -o -g $AGENT_GID node \
  && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node \
  && chown -R root:root /opt/venv \
  && chmod -R a-w /opt/venv

USER ${AGENT_UID}:${AGENT_GID}
WORKDIR /home/agent

# Prevent git "dubious ownership" errors on Windows/WSL2 bind-mounted worktrees
RUN git config --global --add safe.directory '*'

# Sandcastle bind-mounts the git worktree at /home/agent/workspace
ENTRYPOINT ["sleep", "infinity"]
