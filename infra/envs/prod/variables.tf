variable "project_id" {
  type        = string
  description = "Production project ID from the prod GitHub Environment."
  nullable    = false
}

variable "region" {
  type        = string
  description = "Production Cloud Run and Cloud Tasks region."
  nullable    = false
}

variable "receipt_worker_service_name" {
  type        = string
  description = "Name of the existing private Cloud Run receipt worker. Set after the first deployment to bind its invoker."
  default     = null

  validation {
    condition     = var.receipt_worker_service_name == null ? true : can(regex("^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$", var.receipt_worker_service_name))
    error_message = "Use a Cloud Run service name (not a URL), or null before the worker exists."
  }
}
