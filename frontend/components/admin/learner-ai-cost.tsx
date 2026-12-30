'use client';

// Chi phí AI của một học viên (ADMINIA-0074 FR-026; mục 426 · D-463).
// Reads GET /admin/learners/{ref}/ai-cost?window=7|30|90 (default 30).
// The response schema has no total call count, so `totalCalls` is summed from
// `by_feature[].calls` on the client. Errors/503 never render "0 USD".
import { useEffect, useState } from 'react';

import { messageOf } from '@/components/admin-directory-ui';
import {
  getLearnerAiCost,
  type AiCostWindowDays,
  type LearnerAiCostWire,
} from '@/lib/admin-learners-api';
import { aiFeatureLabel } from '@/lib/admin-overview-model.mjs';

const WINDOWS: readonly AiCostWindowDays[] = [7, 30, 90];
const UNKNOWN_FEATURE = 'Không rõ tính năng';

const USD_FORMAT = new Intl.NumberFormat('vi-VN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const COUNT_FORMAT = new Intl.NumberFormat('vi-VN');

function isAbortError(caught: unknown): boolean {
  if (caught instanceof DOMException && caught.name === 'AbortError') return true;
  return Boolean(
    caught
    && typeof caught === 'object'
    && 'name' in caught
    && (caught as { name?: unknown }).name === 'AbortError',
  );
}

function formatUsdValue(costUsd: number): string {
  return `${USD_FORMAT.format(costUsd)} USD`;
}

function formatCostLabel(costUsd: number, totalCalls: number, unpricedCalls: number): string {
  const pricedCalls = totalCalls - unpricedCalls;
  if (totalCalls > 0 && costUsd === 0) {
    return pricedCalls > 0 ? '<0,01 USD' : 'Chưa có giá';
  }
  return formatUsdValue(costUsd);
}

type AiCostRow = {
  key: string;
  label: string;
  calls: number;
  costUsd: number;
  costText: string;
  unpricedCalls: number;
};

type AiCostState =
  | { kind: 'loading'; ref: string; windowDays: AiCostWindowDays }
  | { kind: 'ready'; ref: string; windowDays: AiCostWindowDays; payload: LearnerAiCostWire }
  | { kind: 'error'; ref: string; windowDays: AiCostWindowDays; message: string };

function buildRows(byFeature: LearnerAiCostWire['by_feature']): AiCostRow[] {
  return byFeature
    .map((item, idx) => {
      const rawName = typeof item.feature === 'string' ? item.feature.trim() : '';
      const label = rawName ? aiFeatureLabel(rawName) : UNKNOWN_FEATURE;
      const calls = Number.isFinite(item.calls) ? item.calls : 0;
      const unpricedCalls = Number.isFinite(item.unpriced_calls) ? item.unpriced_calls : 0;
      const costUsd = Number.isFinite(item.cost_usd) ? item.cost_usd : 0;
      return {
        key: `${rawName || 'unknown'}:${idx}`,
        label,
        calls,
        costUsd,
        costText: formatCostLabel(costUsd, calls, unpricedCalls),
        unpricedCalls,
      };
    })
    .sort((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      return a.label.localeCompare(b.label, 'vi');
    });
}

export function LearnerAiCost({ learnerRef }: { learnerRef: string }) {
  const [windowDays, setWindowDays] = useState<AiCostWindowDays>(30);
  const [retryCount, setRetryCount] = useState(0);
  const [state, setState] = useState<AiCostState>({
    kind: 'loading',
    ref: learnerRef,
    windowDays: 30,
  });

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setState({ kind: 'loading', ref: learnerRef, windowDays });

    void (async () => {
      try {
        const payload = await getLearnerAiCost(learnerRef, windowDays, controller.signal);
        if (disposed || controller.signal.aborted) return;
        if (!payload || !Array.isArray(payload.by_feature)) {
          setState({
            kind: 'error',
            ref: learnerRef,
            windowDays,
            message: 'Chưa đọc được chi phí AI.',
          });
          return;
        }
        setState({ kind: 'ready', ref: learnerRef, windowDays, payload });
      } catch (caught) {
        if (disposed || controller.signal.aborted || isAbortError(caught)) return;
        setState({
          kind: 'error',
          ref: learnerRef,
          windowDays,
          message: messageOf(caught),
        });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [learnerRef, windowDays, retryCount]);

  const current = state.ref === learnerRef && state.windowDays === windowDays ? state : null;

  let body: React.ReactNode;
  if (!current || current.kind === 'loading') {
    body = <p className="la-note" role="status">Đang đọc chi phí AI…</p>;
  } else if (current.kind === 'error') {
    body = (
      <p className="la-warning" role="alert">
        {current.message}{' '}
        <button
          type="button"
          className="adm-btn-secondary"
          onClick={() => setRetryCount((n) => n + 1)}
        >
          Thử lại
        </button>
      </p>
    );
  } else {
    const { payload } = current;
    const rows = buildRows(payload.by_feature);
    // Schema `LearnerAiCost` has no total call field: sum `by_feature[].calls`.
    const totalCalls = rows.reduce((sum, row) => sum + row.calls, 0);
    const unpricedCalls = Number.isFinite(payload.unpriced_calls) ? payload.unpriced_calls : 0;
    const totalUsd = Number.isFinite(payload.total_usd) ? payload.total_usd : 0;
    const activeWindow = payload.window_days || windowDays;

    if (totalCalls === 0) {
      body = <p className="la-empty">Chưa dùng AI trong {activeWindow} ngày</p>;
    } else {
      const totalLabel = formatCostLabel(totalUsd, totalCalls, unpricedCalls);
      body = (
        <>
          <p className="lp-ai-cost__total">
            <strong>{totalLabel} · {COUNT_FORMAT.format(totalCalls)} lượt</strong>
          </p>
          {unpricedCalls > 0 ? (
            <p className="la-note">
              {COUNT_FORMAT.format(unpricedCalls)} lượt chưa có giá, không tính vào tổng
            </p>
          ) : null}
          <table className="lp-table">
            <thead>
              <tr>
                <th scope="col">Tính năng</th>
                <th scope="col">Lượt gọi</th>
                <th scope="col">Chi phí</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <th scope="row">{row.label}</th>
                  <td>{COUNT_FORMAT.format(row.calls)}</td>
                  <td>{row.costText}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      );
    }
  }

  return (
    <section className="lp-block" aria-labelledby="lp-ai-cost">
      <div className="lp-log__head">
        <h2 id="lp-ai-cost">Chi phí AI</h2>
        <div role="group" aria-label="Khoảng thời gian chi phí AI">
          {WINDOWS.map((days) => (
            <button
              key={days}
              type="button"
              className={windowDays === days ? 'adm-btn-primary' : 'adm-btn-secondary'}
              aria-pressed={windowDays === days}
              onClick={() => setWindowDays(days)}
            >
              {days} ngày
            </button>
          ))}
        </div>
      </div>
      {body}
    </section>
  );
}
