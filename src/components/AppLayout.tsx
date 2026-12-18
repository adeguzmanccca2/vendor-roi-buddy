import { ReactNode } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { LayoutDashboard, Building2, Users, LogOut, Shield, Store, ListChecks, TrendingUp, Receipt, Plug, FileBarChart, GitBranch, Car, Target, Loader2, UserCircle, ChevronDown } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { useActiveOrg } from '@/hooks/useActiveOrg';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { orgLogoUrl } from '@/lib/orgLogo';

function DealershipStatus({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  if (!error) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading your dealership…
      </div>
    );
  }
  return (
    <div className="space-y-3 text-sm" role="alert">
      <p className="font-medium text-foreground">Your dealerships could not be loaded.</p>
      <p className="text-muted-foreground">The system may be busy, for example while a large file is importing. Your data is safe.</p>
      <Button size="sm" onClick={onRetry}>Try again</Button>
    </div>
  );
}

function DealershipLogo({ path, name, className }: { path: string | null | undefined; name: string; className?: string }) {
  const url = orgLogoUrl(path);
  if (!url) return null;
  return <img src={url} alt={`${name} logo`} className={cn('object-contain', className)} />;
}

export default function AppLayout({ children }: { children: ReactNode }) {
  const { isAdmin, profile, signOut } = useAuth();
  const { orgs, activeOrgId, setActiveOrgId, activeOrg, loading: orgsLoading, error: orgsError, retry } = useActiveOrg();
  const navigate = useNavigate();
  const location = useLocation();

  // Pages say "Select a dealership" when there is none, which is wrong while
  // the list is still loading or failed to load. Admin pages don't need one.
  const needsOrg = !location.pathname.startsWith('/admin') && !(isAdmin && location.pathname === '/');
  const waitingForOrg = needsOrg && !activeOrgId && (orgsLoading || !!orgsError);

  const adminLinks = [
    { to: '/admin', label: 'Overview', icon: LayoutDashboard, end: true },
    { to: '/admin/portal/dealerships', label: 'Dealerships', icon: Building2 },
    { to: '/admin/users', label: 'Users', icon: Users },
    { to: '/vendors', label: 'Vendors', icon: Store },
    { to: '/leads', label: 'Leads', icon: ListChecks },
    { to: '/sales', label: 'Sales', icon: Receipt },
    { to: '/likely-to-buy', label: 'Likely to Buy', icon: Target },
    { to: '/attribution', label: 'Attribution', icon: TrendingUp },
    { to: '/source-rules', label: 'Source Rules', icon: GitBranch },
    { to: '/inventory', label: 'Inventory', icon: Car },
    { to: '/integrations', label: 'Integrations', icon: Plug },
    { to: '/profile', label: 'Profile', icon: UserCircle },
  ];

  const clientLinks = [
    { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
    { to: '/vendors', label: 'Vendors', icon: Store },
    { to: '/leads', label: 'Leads', icon: ListChecks },
    { to: '/sales', label: 'Sales', icon: Receipt },
    { to: '/likely-to-buy', label: 'Likely to Buy', icon: Target },
    { to: '/attribution', label: 'Attribution', icon: TrendingUp },
    { to: '/source-rules', label: 'Source Rules', icon: GitBranch },
    { to: '/inventory', label: 'Inventory', icon: Car },
    { to: '/integrations', label: 'Integrations', icon: Plug },
    { to: '/profile', label: 'Profile', icon: UserCircle },
  ];

  const links = isAdmin ? adminLinks : clientLinks;

  const handleSignOut = async () => {
    await signOut();
    navigate('/auth', { replace: true });
  };

  return (
    <div className="flex min-h-screen bg-background">
      <aside className="hidden w-60 print:!hidden flex-col border-r border-border bg-card lg:flex">
        <div className="border-b border-border px-6 py-4">
          <div className="flex items-center gap-2">
            {isAdmin && <Shield className="h-4 w-4 text-primary" />}
            <h2 className="text-lg font-bold text-foreground">Vendor ROI</h2>
          </div>
          <p className="text-xs text-muted-foreground">
            {isAdmin ? 'Admin Portal' : 'Dealership Portal'}
          </p>
        </div>

        {isAdmin && orgs.length > 0 && (
          <div className="border-b border-border p-3">
            {activeOrg && (
              <DealershipLogo path={activeOrg.logo_path} name={activeOrg.name} className="mb-2 h-14 w-full" />
            )}
            <p className="mb-1 px-1 text-xs font-medium text-muted-foreground">Active dealership</p>
            <Select value={activeOrgId ?? ''} onValueChange={v => setActiveOrgId(v)}>
              <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Choose..." /></SelectTrigger>
              <SelectContent>
                {orgs.map(o => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        )}

        {!isAdmin && activeOrg && (
          <div className="border-b border-border p-3">
            <DealershipLogo path={activeOrg.logo_path} name={activeOrg.name} className="mb-2 h-14 w-full" />
            <p className="mb-1 px-1 text-xs font-medium text-muted-foreground">Dealership</p>
            {orgs.length > 1 ? (
              <Select value={activeOrgId ?? ''} onValueChange={v => setActiveOrgId(v)}>
                <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Choose..." /></SelectTrigger>
                <SelectContent>
                  {orgs.map(o => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}
                </SelectContent>
              </Select>
            ) : (
              <p className="px-1 text-sm font-medium text-foreground">{activeOrg.name}</p>
            )}
          </div>
        )}

        <nav className="flex-1 space-y-1 p-3">
          {links.map(link => {
            const active = link.end
              ? location.pathname === link.to
              : location.pathname.startsWith(link.to);
            return (
              <NavLink
                key={link.to}
                to={link.to}
                end={link.end}
                className={cn(
                  'flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors',
                  active
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <link.icon className="h-4 w-4" />
                {link.label}
              </NavLink>
            );
          })}
        </nav>

        <div className="border-t border-border p-3">
          <p className="px-3 text-[10px] text-muted-foreground">v{__COMMIT_HASH__}</p>
        </div>
      </aside>

      {/* Mobile top bar */}
      <div className="fixed left-0 right-0 top-0 z-50 print:!hidden flex items-center justify-between border-b border-border bg-card px-4 py-3 lg:hidden">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {activeOrg && (
            <DealershipLogo path={activeOrg.logo_path} name={activeOrg.name} className="h-8 w-16 shrink-0" />
          )}
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-foreground">Vendor ROI</h2>
            <p className="truncate text-xs text-muted-foreground">{activeOrg?.name ?? (isAdmin ? 'Admin' : 'Dealership')}</p>
          </div>
        </div>
        {(isAdmin || orgs.length > 1) && orgs.length > 0 && (
          <Select value={activeOrgId ?? ''} onValueChange={v => setActiveOrgId(v)}>
            <SelectTrigger className="h-8 w-32 text-xs"><SelectValue placeholder="Org" /></SelectTrigger>
            <SelectContent>
              {orgs.map(o => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        <Button variant="ghost" size="sm" className="ml-1" onClick={() => navigate('/profile')} aria-label="Profile">
          <UserCircle className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="sm" onClick={handleSignOut} aria-label="Sign out">
          <LogOut className="h-4 w-4" />
        </Button>
      </div>

      {/* Mobile bottom nav */}
      <div className="fixed bottom-0 left-0 right-0 z-50 print:!hidden flex overflow-x-auto border-t border-border bg-card lg:hidden">
        {links.map(link => {
          const active = link.end
            ? location.pathname === link.to
            : location.pathname.startsWith(link.to);
          return (
            <NavLink
              key={link.to}
              to={link.to}
              end={link.end}
              className={cn(
                'flex flex-1 min-w-[70px] flex-col items-center gap-1 py-2 text-[10px]',
                active ? 'text-primary' : 'text-muted-foreground',
              )}
            >
              <link.icon className="h-4 w-4" />
              {link.label}
            </NavLink>
          );
        })}
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Desktop top bar: who is signed in, Profile and Sign Out. */}
        <header className="hidden print:!hidden items-center justify-end border-b border-border bg-card px-6 py-2 lg:flex">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="h-auto gap-2 px-2 py-1.5">
                <UserCircle className="h-6 w-6 text-muted-foreground" />
                <span className="max-w-[16rem] truncate text-sm font-medium text-foreground">
                  {profile?.full_name || profile?.email || 'User'}
                </span>
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel className="font-normal">
                <p className="truncate text-sm font-medium text-foreground">{profile?.full_name || 'User'}</p>
                <p className="truncate text-xs text-muted-foreground">{profile?.email}</p>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => navigate('/profile')}>
                <UserCircle className="mr-2 h-4 w-4" /> Profile
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={handleSignOut}>
                <LogOut className="mr-2 h-4 w-4" /> Sign Out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </header>
        <main className="flex-1 overflow-auto p-6 pb-20 pt-20 lg:pb-6 lg:pt-6 print:overflow-visible print:!p-0">{waitingForOrg ? <DealershipStatus error={orgsLoading ? null : orgsError} onRetry={retry} /> : children}</main>
      </div>
    </div>
  );
}
