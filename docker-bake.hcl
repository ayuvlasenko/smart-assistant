variable "REGISTRY" {
  default = ""
}

variable "SHORT_SHA" {
  default = "latest"
}

group "default" {
  targets = ["server", "clicker"]
}

target "server" {
  dockerfile = "server.dockerfile"
  tags       = ["${REGISTRY}/smart-assistant-server:${SHORT_SHA}"]
}

target "clicker" {
  dockerfile = "clicker.dockerfile"
  tags       = ["${REGISTRY}/smart-assistant-clicker:${SHORT_SHA}"]
}
