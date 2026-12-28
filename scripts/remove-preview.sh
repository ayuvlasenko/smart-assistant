#!/usr/bin/env bash
set -euo pipefail

resource="pr-$1"
namespace=smart-assistant-preview

helm uninstall "smart-assistant-$resource" --namespace "$namespace" --ignore-not-found --wait --timeout 5m
kubectl delete job "migration-$resource" --namespace "$namespace" --ignore-not-found
