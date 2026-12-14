// FILE: UsageAnalyticsPanel.tsx
// Purpose: The Usage Analytics tab: cost and tokens by day, provider, model, and
//          project, plus cache use, turn origin, and weekly rhythm. "In Synara" uses
//          Synara's own records; "This Mac" / "This Device" also reads Claude Code and
//          Codex session files. Cost is at API rates: the provider's own figure when it
//          reports one, else the tokens at API list prices.
// Layer: Web settings feature
// Exports: UsageAnalyticsPanel

import type { StatsUsageAnalyticsScope } from "@synara/contracts";
import {
  formatCompact as formatProfileCompact,
  formatNumber as formatProfileNumber,
} from "@synara/profile-ui/formatting";
import { InsightRow, ModelUsageRow, StatTileGrid } from "@synara/profile-ui/sections";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { getFormatLocale, t, useTranslation } from "~/i18n";

import { serverUsageAnalyticsQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { SegmentedPicker } from "../SegmentedPicker";
import { ProviderIcon } from "../ProviderIcon";
import { Button } from "../ui/button";
import { ChartLegend, DailyBarChart, ProviderLineChart, RhythmChart } from "./UsageAnalyticsCharts";
import {
  buildUsageAnalyticsView,
  localDayKey,
  percentChange,
  PROVIDER_SERIES_COLOR,
  providerLabel,
  usageAnalyticsDeviceScope,
  type UsageAnalyticsMetric,
  type UsageAnalyticsProvider,
  type UsageAnalyticsProviderTotal,
  type UsageAnalyticsRange,
  type UsageAnalyticsView,
  type UsageAnalyticsWindow,
  usageAnalyticsWindow,
} from "./usageAnalytics.logic";
import { SettingsCard, SettingsListRow } from "./SettingsPanelPrimitives";

const RANGES: ReadonlyArray<UsageAnalyticsRange> = ["7d", "30d", "90d", "1y"];

/** The server request for a window: it includes the period before, when fetched. */
function analyticsRequest(window: UsageAnalyticsWindow, scope: StatsUsageAnalyticsScope) {
  return {
    from: (window.previousFrom ?? window.from).toISOString(),
    to: window.to.toISOString(),
    scope,
  };
}

function formatTokens(value: number): string {
  return formatProfileCompact(value, getFormatLocale());
}

function formatNumber(value: number): string {
  return formatProfileNumber(value, getFormatLocale());
}

/** A section heading with a one-line explanation and an optional control on the right. */
function SectionTitle(props: { title: string; detail?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 space-y-0.5">
        <h3 className="text-ui-lg font-semibold text-foreground">{props.title}</h3>
        {props.detail ? <p className="text-ui text-muted-foreground">{props.detail}</p> : null}
      </div>
      {props.action}
    </div>
  );
}

function ChangeLabel(props: { change: number | null }) {
  if (props.change === null) return null;
  const up = props.change >= 0;
  return (
    <span className={cn("text-ui-sm", up ? "text-info" : "text-muted-foreground")}>
      {up ? "↑" : "↓"}{" "}
      {t("settings:analytics_change", {
        change: Math.abs(props.change).toLocaleString(getFormatLocale()),
      })}
    </span>
  );
}

function ShareBar(props: { share: number; color: string }) {
  return (
    <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.07]">
      <div
        className="h-1 rounded-full"
        style={{ width: `${Math.max(0, Math.min(100, props.share))}%`, background: props.color }}
      />
    </div>
  );
}

/** The provider's icon; a neutral dot when the provider is unknown. */
function ProviderMark(props: { provider: UsageAnalyticsProvider }) {
  return props.provider === "unknown" ? (
    <span
      className="size-2 shrink-0 rounded-full"
      style={{ background: PROVIDER_SERIES_COLOR.unknown }}
    />
  ) : (
    <ProviderIcon provider={props.provider} className="size-3.5 shrink-0" />
  );
}

function percentOf(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 1000) / 10 : 0;
}

export function UsageAnalyticsPanel({
  initialScope = "synara",
}: {
  initialScope?: StatsUsageAnalyticsScope;
} = {}) {
  useTranslation();
  const [range, setRange] = useState<UsageAnalyticsRange>("30d");
  const [metricChoice, setMetricChoice] = useState<UsageAnalyticsMetric | null>(null);
  const [scope, setScope] = useState<StatsUsageAnalyticsScope>(initialScope);
  const isMac = usageAnalyticsDeviceScope() === "mac";
  const deviceScope = {
    pickerLabel: t(isMac ? "settings:analytics_thisMac" : "settings:analytics_thisDevice"),
    inlineLabel: t(
      isMac ? "settings:analytics_thisMacInline" : "settings:analytics_thisDeviceInline",
    ),
  };
  const todayKey = localDayKey(new Date());
  // Recomputed once a day so the query keys stay stable within a day.
  const windows = useMemo(() => {
    const noon = new Date(`${todayKey}T12:00:00`);
    return new Map(RANGES.map((option) => [option, usageAnalyticsWindow(option, noon)]));
  }, [todayKey]);
  const window = windows.get(range) ?? usageAnalyticsWindow(range, new Date());
  const query = useQuery(serverUsageAnalyticsQueryOptions(analyticsRequest(window, scope)));
  // While a new period loads, the previous result stays on screen with its own
  // window, so its numbers are never laid over the new period's days.
  const data = query.data;
  const dataWindow = useMemo(() => {
    if (!data) return window;
    return (
      [...windows.values()].find((candidate) => {
        const request = analyticsRequest(candidate, data.scope);
        return request.from === data.from && request.to === data.to;
      }) ?? window
    );
  }, [data, window, windows]);
  const view = useMemo(
    () => (data ? buildUsageAnalyticsView(data, dataWindow) : null),
    [data, dataWindow],
  );
  const loadingNewPeriod = query.isPlaceholderData;
  const metric: UsageAnalyticsMetric =
    metricChoice ?? (view && view.totals.costUsd > 0 ? "cost" : "tokens");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedPicker<UsageAnalyticsMetric>
            ariaLabel={t("settings:analytics_metric")}
            className="w-44"
            value={metric}
            onValueChange={setMetricChoice}
            options={[
              { value: "cost", label: t("settings:analytics_cost") },
              { value: "tokens", label: t("settings:analytics_tokens") },
            ]}
          />
          <SegmentedPicker<UsageAnalyticsRange>
            ariaLabel={t("settings:analytics_period")}
            className="w-60"
            value={range}
            onValueChange={setRange}
            options={[
              { value: "7d", label: t("settings:analytics_rangeDays", { days: 7 }) },
              { value: "30d", label: t("settings:analytics_rangeDays", { days: 30 }) },
              { value: "90d", label: t("settings:analytics_rangeDays", { days: 90 }) },
              { value: "1y", label: t("settings:analytics_rangeYear") },
            ]}
          />
        </div>
        <SegmentedPicker<StatsUsageAnalyticsScope>
          ariaLabel={t("settings:analytics_scope")}
          className="w-52"
          value={scope}
          onValueChange={setScope}
          options={[
            { value: "synara", label: t("settings:analytics_inSynara") },
            { value: "mac", label: deviceScope.pickerLabel },
          ]}
        />
      </div>
      {query.isError && !view ? (
        <SettingsCard>
          <SettingsListRow
            title={t("settings:analytics_loadFailed")}
            actions={
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
                {t("settings:analytics_retry")}
              </Button>
            }
          />
        </SettingsCard>
      ) : !view ? (
        <SettingsCard>
          <SettingsListRow title={t("settings:analytics_loading")} />
        </SettingsCard>
      ) : view.totals.tokens === 0 && view.totals.costUsd === 0 && view.totals.turns === 0 ? (
        <SettingsCard>
          <SettingsListRow
            title={t("settings:analytics_empty")}
            description={
              scope === "mac"
                ? t("settings:analytics_emptyLocal", { device: deviceScope.inlineLabel })
                : t("settings:analytics_emptySynara")
            }
          />
        </SettingsCard>
      ) : (
        <div
          aria-busy={loadingNewPeriod}
          className={cn("transition-opacity duration-150", loadingNewPeriod && "opacity-50")}
        >
          <UsageAnalyticsBody
            view={view}
            metric={metric}
            rangeDays={dataWindow.days.length}
            deviceScopeInlineLabel={deviceScope.inlineLabel}
          />
        </div>
      )}
    </div>
  );
}

function UsageAnalyticsBody(props: {
  view: UsageAnalyticsView;
  metric: UsageAnalyticsMetric;
  rangeDays: number;
  deviceScopeInlineLabel: string;
}) {
  const { view, metric } = props;
  const { formatLocale } = useTranslation();
  const usd = useMemo(
    () =>
      new Intl.NumberFormat(formatLocale, {
        style: "currency",
        currency: "USD",
        currencyDisplay: "narrowSymbol",
      }),
    [formatLocale],
  );
  const formatUsd = (value: number) => usd.format(value);
  const formatUsdShort = (value: number) =>
    value >= 1000
      ? `$${formatTokens(value)}`
      : value >= 10
        ? `$${Math.round(value).toLocaleString(formatLocale)}`
        : usd.format(value);
  const [hidden, setHidden] = useState<ReadonlySet<UsageAnalyticsProvider>>(() => new Set());
  const format = metric === "cost" ? formatUsdShort : formatTokens;
  const valueOf = (amount: { tokens: number; costUsd: number }) =>
    metric === "cost" ? amount.costUsd : amount.tokens;
  const total = valueOf(view.totals);
  const providers = view.providers.filter((provider) => valueOf(provider) > 0);
  // In Cost, a provider whose tokens have no API price stays listed, marked as such.
  const unpricedProviders =
    metric === "cost"
      ? view.providers.filter(
          (provider) =>
            provider.costUsd <= 0 && provider.tokens > 0 && provider.provider !== "unknown",
        )
      : [];
  const legendProviders = providers.map((provider) => provider.provider);
  const seriesProviders = legendProviders.filter((provider) => !hidden.has(provider));
  const toggleProvider = (provider: UsageAnalyticsProvider) =>
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(provider)) next.delete(provider);
      else next.add(provider);
      return next;
    });
  const legend = (
    <ChartLegend
      providers={legendProviders}
      unpriced={unpricedProviders.map((provider) => provider.provider)}
      hidden={hidden}
      onToggle={toggleProvider}
    />
  );
  const peakDay = view.days.reduce<(typeof view.days)[number] | null>(
    (best, day) => (!best || valueOf(day) > valueOf(best) ? day : best),
    null,
  );
  const weekdays = view.days.filter((day) => day.date.getDay() !== 0 && day.date.getDay() !== 6);
  const weekdayAverage = weekdays.length
    ? weekdays.reduce((sum, day) => sum + valueOf(day), 0) / weekdays.length
    : 0;
  const providerNames = (source: UsageAnalyticsProviderTotal["costSource"]) =>
    view.providers
      .filter(
        (provider) =>
          provider.costSource === source &&
          (provider.tokens > 0 || provider.costUsd > 0) &&
          provider.provider !== "unknown",
      )
      .map((provider) => providerLabel(provider.provider))
      .join(", ");
  const reportedNames = providerNames("reported");
  const estimatedNames = providerNames("estimated");
  // Providers with unpriced tokens are explained by the notes about those tokens.
  const tokenOnlyNames = view.providers
    .filter(
      (provider) =>
        provider.costSource === null &&
        provider.tokens > 0 &&
        provider.provider !== "unknown" &&
        !view.unpriced.providers.has(provider.provider),
    )
    .map((provider) => providerLabel(provider.provider))
    .join(", ");
  const pricesUpdated = view.pricing.fetchedAt
    ? new Date(view.pricing.fetchedAt).toLocaleDateString(formatLocale, {
        month: "short",
        day: "numeric",
      })
    : null;
  const originTotal = view.origins.user + view.origins.automation + view.origins.agent;
  // Ranked by the metric on screen, so "Cost" shows the most expensive first.
  const byMetric = <T extends { tokens: number; costUsd: number }>(left: T, right: T) =>
    valueOf(right) - valueOf(left) || right.tokens - left.tokens;
  const models = view.models.toSorted(byMetric);
  const projects = view.projects.filter((project) => valueOf(project) > 0).toSorted(byMetric);
  const modelMax = Math.max(1, ...models.map((model) => valueOf(model)));
  const projectTotal = projects.reduce((sum, project) => sum + valueOf(project), 0);

  return (
    // Layout follows the settings column, not the window: the sidebar takes a
    // varying share of the window.
    <div className="@container flex flex-col gap-12">
      <section className="flex flex-col gap-6">
        <div className="flex flex-col gap-8 @3xl:flex-row @3xl:gap-10">
          <div className="flex flex-col gap-1.5 @3xl:w-60 @3xl:shrink-0">
            <span className="text-ui-sm text-muted-foreground">
              {metric === "cost"
                ? t("settings:analytics_apiCost")
                : t("settings:analytics_processedTokens")}
            </span>
            <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
              {metric === "cost" ? formatUsd(total) : formatNumber(total)}
            </span>
            <ChangeLabel
              change={
                // Claude Code deletes old session files, so an earlier period on
                // this Mac can look emptier than it was.
                view.scope === "mac"
                  ? null
                  : percentChange(total, view.previous ? valueOf(view.previous) : null)
              }
            />
            <span className="text-ui-sm text-muted-foreground">
              {metric === "cost"
                ? t("settings:analytics_apiRatesNote")
                : t("settings:analytics_cacheRead", {
                    tokens: formatTokens(view.totals.cacheReadTokens),
                  })}
            </span>
            <ul className="mt-4 flex flex-col gap-3.5">
              {providers.map((provider) => (
                <ModelUsageRow
                  key={provider.provider}
                  icon={<ProviderMark provider={provider.provider} />}
                  model={providerLabel(provider.provider)}
                  detail={t("settings:analytics_turnCount", {
                    turns: formatNumber(provider.turns),
                  })}
                  percent={percentOf(valueOf(provider), total)}
                  stat={`${format(valueOf(provider))} · ${percentOf(valueOf(provider), total)}%`}
                  barColor={PROVIDER_SERIES_COLOR[provider.provider]}
                />
              ))}
              {unpricedProviders.map((provider) => (
                <ModelUsageRow
                  key={provider.provider}
                  icon={<ProviderMark provider={provider.provider} />}
                  model={providerLabel(provider.provider)}
                  detail={t("settings:analytics_turnCount", {
                    turns: formatNumber(provider.turns),
                  })}
                  percent={0}
                  stat={t("settings:analytics_noPrice")}
                  barColor="transparent"
                />
              ))}
            </ul>
          </div>
          <div className="@container/daily flex min-w-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-ui font-semibold text-foreground">
                {metric === "cost"
                  ? t("settings:analytics_dailyCost")
                  : t("settings:analytics_dailyTokens")}
              </span>
              {legend}
            </div>
            <DailyBarChart
              days={view.days}
              providers={seriesProviders}
              metric={metric}
              format={format}
              width={540}
              height={200}
            />
            <dl className="grid gap-x-6 gap-y-1.5 border-t pt-3 @md/daily:grid-cols-3">
              <InsightRow
                label={t("settings:analytics_peakDay")}
                value={
                  peakDay && valueOf(peakDay) > 0
                    ? `${peakDay.date.toLocaleDateString(formatLocale, { month: "short", day: "numeric" })} · ${format(valueOf(peakDay))}`
                    : "—"
                }
              />
              <InsightRow
                label={t("settings:analytics_weekdayAverage")}
                value={format(weekdayAverage)}
              />
              <InsightRow
                label={t("settings:analytics_activeDays")}
                value={t("settings:analytics_daysOf", {
                  days: view.activeDays,
                  total: props.rangeDays,
                })}
              />
            </dl>
          </div>
        </div>
        <StatTileGrid
          fitContainer
          tiles={[
            {
              label: t("settings:analytics_processed"),
              value: formatTokens(view.totals.tokens),
              detail: t("settings:analytics_perActiveDay", {
                tokens: formatTokens(view.activeDays ? view.totals.tokens / view.activeDays : 0),
              }),
            },
            {
              label: t("settings:analytics_cacheReads"),
              value: formatTokens(view.totals.cacheReadTokens),
              detail: t("settings:analytics_tokenPercent", {
                percent: percentOf(view.totals.cacheReadTokens, view.totals.tokens),
              }),
            },
            {
              label: t("settings:analytics_turns"),
              value: formatNumber(view.totals.turns),
              detail: t("settings:analytics_failedTurns", {
                turns: formatNumber(view.totals.failedTurns),
              }),
            },
            {
              label: t("settings:analytics_apiCost"),
              value: formatUsd(view.totals.costUsd),
              detail:
                view.totals.turns > 0
                  ? t("settings:analytics_perTurn", {
                      cost: formatUsd(view.totals.costUsd / view.totals.turns),
                    })
                  : t("settings:analytics_noTurns"),
            },
            {
              label: t("settings:analytics_activeDays"),
              value: `${view.activeDays}`,
              detail: t("settings:analytics_periodDays", { days: props.rangeDays }),
            },
          ]}
        />
      </section>

      <section className="flex flex-col gap-4">
        <SectionTitle
          title={
            metric === "cost"
              ? t("settings:analytics_costByProvider")
              : t("settings:analytics_tokensByProvider")
          }
          detail={t("settings:analytics_providerChartDetail")}
          action={legend}
        />
        <ProviderLineChart
          days={view.days}
          providers={seriesProviders}
          metric={metric}
          format={format}
        />
      </section>

      <section className="flex flex-col gap-4">
        <SectionTitle
          title={t("settings:analytics_models")}
          detail={
            models[0]
              ? metric === "cost"
                ? t("settings:analytics_topModelCost", { model: models[0].model })
                : t("settings:analytics_topModelTokens", { model: models[0].model })
              : t("settings:analytics_noModels")
          }
        />
        <SettingsCard>
          <div className="grid grid-cols-[minmax(0,1fr)_4.5rem_5rem] items-center gap-3 px-3 py-2 text-ui-sm text-muted-foreground @md:grid-cols-[minmax(0,1fr)_3.5rem_4.5rem_5.5rem] @xl:grid-cols-[minmax(0,1fr)_4rem_5rem_6rem_6rem]">
            <span>{t("settings:analytics_model")}</span>
            <span className="hidden text-right @md:block">{t("settings:analytics_turns")}</span>
            <span className="text-right">{t("settings:analytics_tokens")}</span>
            <span className="text-right">{t("settings:analytics_cost")}</span>
            <span className="hidden @xl:block">{t("settings:analytics_share")}</span>
          </div>
          {models.slice(0, 12).map((model) => (
            <div
              key={`${model.provider}-${model.model}`}
              className="grid grid-cols-[minmax(0,1fr)_4.5rem_5rem] items-center gap-3 border-t px-3 py-2.5 text-ui @md:grid-cols-[minmax(0,1fr)_3.5rem_4.5rem_5.5rem] @xl:grid-cols-[minmax(0,1fr)_4rem_5rem_6rem_6rem]"
            >
              <span className="flex min-w-0 items-center gap-2 text-foreground">
                <ProviderMark provider={model.provider} />
                <span className="truncate" title={model.model}>
                  {model.model}
                </span>
              </span>
              <span className="hidden text-right tabular-nums text-foreground @md:block">
                {formatNumber(model.turns)}
              </span>
              <span className="text-right tabular-nums text-foreground">
                {formatTokens(model.tokens)}
              </span>
              <span className="text-right tabular-nums text-muted-foreground">
                {model.costUsd > 0 ? formatUsd(model.costUsd) : "—"}
              </span>
              <span className="hidden @xl:block">
                <ShareBar
                  share={(valueOf(model) / modelMax) * 100}
                  color={PROVIDER_SERIES_COLOR[model.provider]}
                />
              </span>
            </div>
          ))}
        </SettingsCard>
      </section>

      <section className="grid gap-10 @3xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <SectionTitle
            title={t("settings:analytics_projects")}
            detail={t("settings:analytics_projectDetail")}
          />
          <ul className="flex flex-col gap-3.5">
            {projects.slice(0, 8).map((project) => (
              <ModelUsageRow
                key={project.projectId ?? "chats"}
                icon={null}
                model={project.title}
                {...(project.projectId ? {} : { detail: t("settings:analytics_outsideProjects") })}
                percent={percentOf(valueOf(project), projectTotal)}
                stat={`${format(valueOf(project))} · ${percentOf(valueOf(project), projectTotal)}%`}
                barColor="var(--foreground)"
              />
            ))}
          </ul>
        </div>
        {originTotal > 0 ? (
          <div className="flex flex-col gap-4">
            <SectionTitle
              title={t("settings:analytics_origin")}
              detail={
                view.scope === "mac"
                  ? t("settings:analytics_originSynara")
                  : t("settings:analytics_originAll")
              }
            />
            <dl className="flex flex-col gap-2.5">
              {(
                [
                  ["user", t("settings:analytics_you")],
                  ["agent", t("settings:analytics_agents")],
                  ["automation", t("settings:analytics_automations")],
                ] as const
              ).map(([origin, label]) => (
                <InsightRow
                  key={origin}
                  label={label}
                  value={`${formatTokens(view.origins[origin])} · ${percentOf(view.origins[origin], originTotal)}%`}
                />
              ))}
            </dl>
          </div>
        ) : null}
      </section>

      <section className="grid gap-10 @3xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <SectionTitle
            title={t("settings:analytics_rhythm")}
            detail={t("settings:analytics_rhythmDetail")}
          />
          <RhythmChart rhythm={view.rhythm} format={formatTokens} />
        </div>
        <div className="flex flex-col gap-4">
          <SectionTitle title={t("settings:analytics_about")} />
          <ul className="flex list-disc flex-col gap-2 pl-4 text-ui text-muted-foreground marker:text-muted-foreground">
            <li>{t("settings:analytics_costExplanation")}</li>
            {reportedNames ? (
              <li>{t("settings:analytics_reportedCost", { providers: reportedNames })}</li>
            ) : null}
            {estimatedNames ? (
              <li>
                {pricesUpdated
                  ? t("settings:analytics_estimatedCostDated", {
                      providers: estimatedNames,
                      date: pricesUpdated,
                    })
                  : t("settings:analytics_estimatedCost", { providers: estimatedNames })}
              </li>
            ) : null}
            {view.unpriced.tokens > 0 ? (
              <li>
                {t(
                  view.pricing.status === "unavailable"
                    ? "settings:analytics_pricesUnavailable"
                    : "settings:analytics_missingPrices",
                  {
                    models: view.unpriced.models.join(", ") || t("settings:analytics_someModels"),
                    tokens: formatTokens(view.unpriced.tokens),
                  },
                )}
              </li>
            ) : null}
            {view.unpriced.unsplitTokens > 0 ? (
              <li>
                {t("settings:analytics_unsplitTokens", {
                  tokens: formatTokens(view.unpriced.unsplitTokens),
                })}
              </li>
            ) : null}
            {tokenOnlyNames ? (
              <li>{t("settings:analytics_tokensOnly", { providers: tokenOnlyNames })}</li>
            ) : null}
            {view.unavailableProviders.length > 0 ? (
              <li>
                {t("settings:analytics_usageUnavailable", {
                  providers: view.unavailableProviders
                    .map((provider) => providerLabel(provider))
                    .join(", "),
                })}
              </li>
            ) : null}
            {view.scope === "mac" && view.sessionFileProviders.length > 0 ? (
              <li>
                {t("settings:analytics_sessionSources", {
                  device: props.deviceScopeInlineLabel,
                  providers: view.sessionFileProviders
                    .map((provider) => providerLabel(provider))
                    .join(", "),
                })}
              </li>
            ) : (
              <li>{t("settings:analytics_synaraSources")}</li>
            )}
            {view.scope === "mac" && view.sessionFileProviders.includes("claudeAgent") ? (
              <li>{t("settings:analytics_claudeRetention")}</li>
            ) : null}
          </ul>
        </div>
      </section>
    </div>
  );
}
