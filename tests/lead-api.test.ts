import { describe, expect, it, vi } from 'vitest';
import {
  formatKeyDockSummary,
  sanitizePageUrl,
  submitKeyDockLead,
  validateKeyDockLead,
} from '../src/core/lead-api.ts';

describe('KeyDock lead intake API client', () => {
  it('rejects invalid email without calling fetch', async () => {
    expect(validateKeyDockLead({ plan: '48h Single-App ($299)', email: 'invalid' })).toMatch(/email/i);
    const spy = vi.fn();
    const res = await submitKeyDockLead(
      { product: 'keydock', plan: '48h Single-App ($299)', email: 'invalid', paymentMethod: 'usd-invoice' },
      spy as unknown as typeof fetch,
    );
    expect(res.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('persists valid booking and returns ref ID', async () => {
    const spy = vi.fn(async () => ({
      ok: true,
      status: 201,
      json: async () => ({
        ok: true,
        ref: 'LD-20261231-A1B2C3',
        receivedAt: '2026-12-31T16:00:00Z',
      }),
    }));
    const res = await submitKeyDockLead(
      {
        product: 'keydock',
        plan: '48h Multi-Product & PayPal Sprint ($450 / ¥2,999)',
        email: 'Founder@IndieApp.dev',
        projectUrl: 'https://indieapp.dev (4,200 active LS keys -> Creem)',
        paymentMethod: 'usd-invoice',
        notes: 'Target cutover before Feb 15',
        pageUrl: 'https://sunxiuguo.github.io/keydock/?secret=1#audit',
      },
      spy as unknown as typeof fetch,
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.ref).toBe('LD-20261231-A1B2C3');
    const body = JSON.parse(String((spy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.product).toBe('keydock');
    expect(body.email).toBe('founder@indieapp.dev');
    expect(body.pageUrl).toBe('https://sunxiuguo.github.io/keydock/');
    expect(sanitizePageUrl('javascript:void(0)')).toBe('');
  });

  it('rejects non-201 or invalid synthetic ref responses', async () => {
    const spy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, ref: 'LD-RECEIVED' }),
    }));
    const res = await submitKeyDockLead(
      { product: 'keydock', plan: '48h Single-App ($299)', email: 'dev@app.cn', paymentMethod: 'afdian-cny' },
      spy as unknown as typeof fetch,
    );
    expect(res.ok).toBe(false);
  });

  it('formats fallback summary cleanly on network error', async () => {
    const spy = vi.fn(async () => {
      throw new Error('network');
    });
    const payload = {
      product: 'keydock' as const,
      plan: '48h Single-App Cutover ($299)',
      email: 'dev@app.cn',
      paymentMethod: 'afdian-cny' as const,
    };
    const res = await submitKeyDockLead(payload, spy as unknown as typeof fetch);
    expect(res.ok).toBe(false);
    expect(formatKeyDockSummary(payload, 'LD-20261231-KD9901')).toContain('LD-20261231-KD9901');
  });
});
