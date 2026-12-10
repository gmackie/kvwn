import { Badge, Empty, LayerCard, Table, Text } from "@cloudflare/kumo"
import type { Binding, WorkerSettings } from "@kvwn/core/api/schema"
import { PlugsIcon } from "@phosphor-icons/react"

const SECRET_TYPES = new Set(["secret_text", "secret_key", "secrets_store_secret"])

const BINDING_VARIANT: Record<string, "purple" | "teal" | "blue" | "orange" | "neutral" | "red"> = {
  kv_namespace: "teal",
  d1: "teal",
  r2_bucket: "teal",
  hyperdrive: "teal",
  queue: "blue",
  service: "blue",
  durable_object_namespace: "purple",
  workflow: "purple",
  ai: "orange",
  vectorize: "orange",
  browser: "orange",
  assets: "blue",
  plain_text: "neutral",
  json: "neutral",
  secret_text: "red",
  secret_key: "red",
  secrets_store_secret: "red",
}

const details = (b: Binding): string => {
  if (SECRET_TYPES.has(b.type)) return "hidden"
  return Object.entries(b)
    .filter(([k]) => k !== "name" && k !== "type")
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("  ")
}

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="flex flex-col gap-2">
    <Text variant="heading" as="h3">
      {title}
    </Text>
    {children}
  </section>
)

export const ConfigPanel = ({ settings }: { settings: WorkerSettings }) => {
  const s = settings
  return (
    <div className="flex flex-col gap-6">
      <Section title="Bindings">
        {s.bindings.length === 0 ? (
          <LayerCard>
            <Empty
              size="sm"
              icon={<PlugsIcon size={32} className="text-kumo-inactive" />}
              title="No bindings"
              description="This worker has no KV, D1, R2, secrets, or service bindings."
            />
          </LayerCard>
        ) : (
          <LayerCard className="p-0">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Name</Table.Head>
                  <Table.Head>Type</Table.Head>
                  <Table.Head>Details</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {s.bindings.map((b) => (
                  <Table.Row key={`${b.type}:${b.name}`}>
                    <Table.Cell>
                      <Text variant="mono">{b.name}</Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge variant={BINDING_VARIANT[b.type] ?? "neutral"}>{b.type}</Badge>
                    </Table.Cell>
                    <Table.Cell>
                      <Text variant="mono-secondary" truncate>
                        {details(b)}
                      </Text>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </LayerCard>
        )}
      </Section>

      <div className="grid gap-6 md:grid-cols-2">
        <Section title="Compatibility">
          <LayerCard className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <Text variant="secondary" size="sm">
                Date
              </Text>
              <Text variant="mono">{s.compatibilityDate ?? "-"}</Text>
            </div>
            <div className="flex flex-col gap-1">
              <Text variant="secondary" size="sm">
                Flags
              </Text>
              <div className="flex flex-wrap gap-1">
                {s.compatibilityFlags.length === 0 ? (
                  <Text variant="secondary" size="sm">
                    none
                  </Text>
                ) : (
                  s.compatibilityFlags.map((f) => (
                    <Badge key={f} variant="outline">
                      {f}
                    </Badge>
                  ))
                )}
              </div>
            </div>
            <div className="flex items-center justify-between">
              <Text variant="secondary" size="sm">
                Usage model
              </Text>
              <Text variant="mono">{s.usageModel ?? "-"}</Text>
            </div>
          </LayerCard>
        </Section>

        <Section title="Observability">
          <LayerCard className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <Text variant="secondary" size="sm">
                Workers Logs
              </Text>
              {s.observability.enabled ? (
                <Badge variant="success" appearance="dot">
                  enabled
                </Badge>
              ) : (
                <Badge variant="warning" appearance="dot">
                  disabled
                </Badge>
              )}
            </div>
            <div className="flex items-center justify-between">
              <Text variant="secondary" size="sm">
                Head sampling rate
              </Text>
              <Text variant="mono">
                {s.observability.enabled ? String(s.observability.headSamplingRate ?? 1) : "-"}
              </Text>
            </div>
            <div className="flex items-center justify-between">
              <Text variant="secondary" size="sm">
                Logpush
              </Text>
              <Text variant="mono">{s.logpush ? "on" : "off"}</Text>
            </div>
            <div className="flex items-center justify-between">
              <Text variant="secondary" size="sm">
                Tail consumers
              </Text>
              <Text variant="mono">{s.tailConsumers.join(", ") || "-"}</Text>
            </div>
            {!s.observability.enabled ? (
              <Text variant="secondary" size="xs">
                Enable with <code>[observability] enabled = true</code> in wrangler.toml to unlock
                invocations and errors.
              </Text>
            ) : null}
          </LayerCard>
        </Section>
      </div>
    </div>
  )
}
