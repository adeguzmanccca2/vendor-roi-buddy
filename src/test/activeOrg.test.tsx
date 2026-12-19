import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { order, auth } = vi.hoisted(() => ({
  order: vi.fn(),
  auth: { user: { id: 'u1' }, isAdmin: true, loading: false, profile: null, signOut: vi.fn(), sessionVerified: true },
}));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: () => ({ select: () => ({ order }) }) } }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

import AppLayout from '@/components/AppLayout';
import { ActiveOrgProvider } from '@/hooks/useActiveOrg';

const show = () => render(
  <MemoryRouter initialEntries={['/leads']}>
    <ActiveOrgProvider><AppLayout><p>the page</p></AppLayout></ActiveOrgProvider>
  </MemoryRouter>,
);
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const ok = { data: [{ id: 'o1', name: 'Test Ford' }], error: null };
const busy = { data: null, error: { message: 'statement timeout' } };

vi.stubGlobal('__COMMIT_HASH__', 'test');

describe('waiting for the dealership list', () => {
  beforeEach(() => { vi.useFakeTimers(); order.mockReset(); localStorage.clear(); });
  afterEach(() => { vi.useRealTimers(); });

  it('says it is loading, then shows the page', async () => {
    let done: (v: unknown) => void = () => {};
    order.mockReturnValue(new Promise(r => { done = r; }));
    show();
    expect(screen.getByText(/Loading your dealership/)).toBeInTheDocument();
    expect(screen.queryByText('the page')).toBeNull();
    await act(async () => { done(ok); });
    expect(screen.getByText('the page')).toBeInTheDocument();
  });

  it('retries by itself when the database is busy', async () => {
    order.mockResolvedValueOnce(busy).mockResolvedValueOnce(ok);
    show();
    await tick(2000);
    expect(screen.getByText('the page')).toBeInTheDocument();
  });

  it('offers Try again after repeated failures', async () => {
    order.mockResolvedValue(busy);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    show();
    await tick(10000);
    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
    order.mockResolvedValue(ok);
    fireEvent.click(screen.getByText('Try again'));
    await tick(0);
    expect(screen.getByText('the page')).toBeInTheDocument();
  });
});
