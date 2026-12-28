{{- define "betterdb-monitor.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "betterdb-monitor.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "betterdb-monitor.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "betterdb-monitor.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "betterdb-monitor.selectorLabels" -}}
app.kubernetes.io/name: {{ include "betterdb-monitor.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
Image reference. An empty tag resolves to "<appVersion>-no-ai" - the standard
(no-AI-deps) image published for every release, matching Docker Hub's `latest`.
*/}}
{{- define "betterdb-monitor.image" -}}
{{- $tag := default (printf "%s-no-ai" .Chart.AppVersion) .Values.image.tag -}}
{{- /* toString so a numeric tag (image.tag: 8 or 0.39 unquoted -> YAML int/float) renders as a string, not a mangled %!s(...) */ -}}
{{- printf "%s:%s" .Values.image.repository (toString $tag) -}}
{{- end -}}

{{/*
Name of the chart-managed Secret (db password / storage URL / license key /
metrics token). Only rendered when at least one of those values is set inline;
bring-your-own existingSecret references bypass it entirely.
*/}}
{{- define "betterdb-monitor.secretName" -}}
{{- printf "%s" (include "betterdb-monitor.fullname" .) -}}
{{- end -}}

{{/*
Whether the chart-managed Secret is needed at all.
*/}}
{{- define "betterdb-monitor.createSecret" -}}
{{- if or (and .Values.db.password (not .Values.db.existingSecret)) (and .Values.storage.url (not .Values.storage.existingSecret)) (and .Values.license.key (not .Values.license.existingSecret)) (and .Values.metrics.token (not .Values.metrics.existingSecret)) -}}
true
{{- end -}}
{{- end -}}

{{/*
Whether the metrics endpoint requires a bearer token, and where it lives. The
same Secret feeds PROMETHEUS_METRICS_TOKEN on the pod and the ServiceMonitor's
scrape credentials, so the two can never disagree.
*/}}
{{- define "betterdb-monitor.metricsToken.enabled" -}}
{{- if or .Values.metrics.token .Values.metrics.existingSecret -}}
true
{{- end -}}
{{- end -}}

{{- define "betterdb-monitor.metricsToken.secretName" -}}
{{- .Values.metrics.existingSecret | default (include "betterdb-monitor.secretName" .) -}}
{{- end -}}

{{- define "betterdb-monitor.metricsToken.secretKey" -}}
{{- ternary .Values.metrics.existingSecretKey "metrics-token" (ne .Values.metrics.existingSecret "") -}}
{{- end -}}

{{/*
Chart labels plus user-supplied extras, each key rendered once. The chart's
labels win, the same as the Service template: an extra that repeats a chart
label is dropped, so no key is emitted twice and the selector labels stay
intact. Call with (dict "ctx" $ "extra" <map>).
*/}}
{{- define "betterdb-monitor.mergedLabels" -}}
{{- $chartLabels := include "betterdb-monitor.labels" .ctx | fromYaml -}}
{{- $extraLabels := dict -}}
{{- range $key, $value := .extra -}}
{{- if not (hasKey $chartLabels $key) -}}
{{- $_ := set $extraLabels $key $value -}}
{{- end -}}
{{- end -}}
{{- include "betterdb-monitor.labels" .ctx }}
{{- with $extraLabels }}
{{ toYaml . }}
{{- end -}}
{{- end -}}

{{/*
Whether BetterDB reads the memory limit of the pods it monitors. An upgrade with
--reuse-values from a release before the podMemoryLimits block has none, and
keeps what it had: no access.
*/}}
{{- define "betterdb-monitor.podMemoryLimits.enabled" -}}
{{- if (.Values.podMemoryLimits | default dict).enabled -}}
true
{{- end -}}
{{- end -}}

{{/*
Whether anything BetterDB does here calls the Kubernetes API, so the pod needs
its ServiceAccount's token: "true" or "false".
*/}}
{{- define "betterdb-monitor.callsKubernetes" -}}
{{- if or (include "betterdb-monitor.podMemoryLimits.enabled" .) (.Values.hyperspikeOperator | default dict).enabled -}}
true
{{- else -}}
false
{{- end -}}
{{- end -}}

{{/*
The namespaces BetterDB may read pods in, comma-separated and each once: the
release namespace when none is listed.
*/}}
{{- define "betterdb-monitor.podMemoryLimits.namespaces" -}}
{{- $names := list -}}
{{- range (.Values.podMemoryLimits | default dict).namespaces -}}
{{- $names = append $names (toString .) -}}
{{- end -}}
{{- $names | default (list .Release.Namespace) | uniq | sortAlpha | join "," -}}
{{- end -}}
