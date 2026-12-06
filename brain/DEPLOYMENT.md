# Deployment

Author: Mokshit Sharma

- `Dockerfile` and `docker-compose.yml`: container setup.
- `deploy/`: `compose` and `container` configuration.
- `render.yaml`: a Render web service named `voicedesk` on the free plan.
- `infra/`: Terraform for AWS, including VPC, load balancer, ECS, ECR, S3, Secrets Manager, CloudWatch alarms, SNS and a budget.
- `.github/workflows/deploy.yml`: deploy workflow.

Which of these is live: TBD – needs owner input.
