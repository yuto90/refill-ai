resource "google_cloud_tasks_queue" "smoke" {
  name     = "refill-staging-smoke"
  location = "asia-northeast1"

  rate_limits {
    max_dispatches_per_second = 1
    max_concurrent_dispatches = 1
  }

  retry_config {
    max_attempts       = 3
    min_backoff        = "10s"
    max_backoff        = "30s"
    max_doublings      = 1
    max_retry_duration = "0s"
  }
}
