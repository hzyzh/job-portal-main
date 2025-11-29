#!/bin/bash
# Set environment variables for running non-functional tests (NFRs)

export FRONTEND_BASE_URL="http://localhost:5173"
export EMPLOYER_EMAIL="your-employer@example.com"
export EMPLOYER_PASSWORD="correct-password"
# Optional tuning:
export NFR_JOBS_PER_WINDOW=3          # smaller dry-run
export NFR_POLL_INTERVAL_MS=10000      # default 15s
export NFR_MAX_POLL_TIME_MS=300000     # 15 minutes per job
