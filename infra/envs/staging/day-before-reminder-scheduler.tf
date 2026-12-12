data "google_cloud_run_v2_service" "smoke_worker" {
  name     = "refill-staging-smoke"
  location = "asia-northeast1"
}

locals {
  day_before_reminder_worker_origin = trimsuffix(data.google_cloud_run_v2_service.smoke_worker.uri, "/")
}

resource "google_cloud_scheduler_job" "day_before_reminder" {
  name             = "refill-staging-day-before-reminder"
  description      = "Trigger staging day-before LINE reminders at 18:00 JST."
  region           = "asia-northeast1"
  schedule         = "0 18 * * *"
  time_zone        = "Asia/Tokyo"
  attempt_deadline = "60s"

  retry_config {
    retry_count          = 1
    min_backoff_duration = "10s"
    max_backoff_duration = "30s"
    max_doublings        = 1
    max_retry_duration   = "0s"
  }

  http_target {
    http_method = "POST"
    uri         = "${local.day_before_reminder_worker_origin}/internal/reminders/day-before"

    oidc_token {
      service_account_email = "refill-smoke-dispatch@${google_cloud_tasks_queue.smoke.project}.iam.gserviceaccount.com"
      audience              = local.day_before_reminder_worker_origin
    }
  }
}
