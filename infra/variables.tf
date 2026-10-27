variable "aws_region" {
  type        = string
  description = "AWS region (Mumbai by default: callers and businesses are in India)."
  default     = "ap-south-1"
}

variable "project_name" {
  type    = string
  default = "voicedesk"
}

variable "environment" {
  type    = string
  default = "staging"
}

variable "container_port" {
  type    = number
  default = 3001
}

variable "image_tag" {
  type        = string
  description = "Immutable image tag (git SHA) pushed by CI."
  default     = "latest-build"
}

variable "task_cpu" {
  type        = number
  description = "Fargate CPU units per task (512 = 0.5 vCPU)."
  default     = 512
}

variable "task_memory" {
  type        = number
  description = "Fargate memory (MiB) per task."
  default     = 1024
}

variable "max_calls_per_task" {
  type        = number
  description = "MAX_CONCURRENT_CALLS per task (the load-tested admission limit is 20)."
  default     = 20
}

variable "desired_count" {
  type    = number
  default = 1
}

variable "max_count" {
  type    = number
  default = 3
}

variable "alb_idle_timeout_seconds" {
  type        = number
  description = "ALB idle timeout; must exceed the longest silent gap on a WebSocket call."
  default     = 300
}

variable "acm_certificate_arn" {
  type        = string
  description = "ACM certificate for HTTPS/WSS. Empty = HTTP only (staging without a domain)."
  default     = ""
}

variable "allowed_origins" {
  type        = string
  description = "Comma-separated browser origins allowed to open /call/connect (ALLOWED_ORIGINS)."
  default     = ""
}

variable "alert_email" {
  type        = string
  description = "Email for alarms and budget notifications. Empty = no subscription."
  default     = ""
}

variable "monthly_budget_usd" {
  type    = number
  default = 60
}
