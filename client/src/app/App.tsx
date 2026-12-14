// App shell (owned by M7, spec 07 §7). Router + auth guard + header + role-based navigation.
//  - Routes and nav entries come from every client module (modules/registry.ts).
//  - Nav shows only the entries for the user's role, sorted by `order` (Badge rendered next to the label).
//  - Below 768 px the side nav collapses into a hamburger menu; for SECURITY it becomes a bottom tab bar.
//  - 401 anywhere → /login?next=<current url>. A guarded URL the role can't use → 403 page.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { Role } from '../../../shared/enums';
import { api } from '../core/api';
import { AuthProvider, useAuth } from '../core/auth';
import type { ModuleRoute, NavItem } from '../core/types';
import { clientModules } from '../modules/registry';
import { Button, ForbiddenPage, Loading, NotFoundPage, RoleBadge } from './ui';

const allRoutes: ModuleRoute[] = clientModules.flatMap((m) => m.routes);
const allNav: NavItem[] = clientModules.flatMap((m) => m.navItems);

export const APP_NAME = 'Campus Interviews';
/** Below this width SECURITY gets a bottom tab bar (keep in sync with app.css). */
export const BOTTOM_NAV_QUERY = '(max-width: 767.98px)';
export const BOTTOM_NAV_HEIGHT = '60px';

/** Nav entries visible to a role, sorted by order (then label). */
export function navForRole(role: Role | null | undefined, items: NavItem[] = allNav): NavItem[] {
  if (!role) return [];
  return items
    .filter((n) => n.roles.includes(role))
    .sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || a.label.localeCompare(b.label));
}

/** The nav item that best matches a path (longest prefix). */
export function activeNavItem(pathname: string, items: NavItem[]): NavItem | undefined {
  return items
    .filter((n) => pathname === n.path || pathname.startsWith(n.path.endsWith('/') ? n.path : n.path + '/'))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

function loginUrl(location: { pathname: string; search: string }) {
  const next = location.pathname + location.search;
  return next && next !== '/' && !next.startsWith('/login') ? `/login?next=${encodeURIComponent(next)}` : '/login';
}

function FullPageLoading() {
  return (
    <div className="ui-full-state">
      <Loading label="Loading…" lines={4} />
    </div>
  );
}

function Guard({ route, children }: { route: ModuleRoute; children: ReactNode }) {
  const auth = useAuth();
  const location = useLocation();
  if (route.public) return <>{children}</>;
  if (auth.status === 'loading') return <FullPageLoading />;
  if (auth.status !== 'authenticated') return <Navigate to={loginUrl(location)} replace />;
  if (auth.me?.mustChangePassword) {
    const pwRoute = allRoutes.find((r) => /password/i.test(r.path) && !r.path.includes(':'));
    if (pwRoute && pwRoute.path !== route.path) return <Navigate to={pwRoute.path} replace />;
  }
  if (route.permission && !auth.can(route.permission)) {
    return route.layout === 'none' ? <ForbiddenPage /> : <Shell><ForbiddenPage /></Shell>;
  }
  return <>{children}</>;
}

function NavBadge({ item }: { item: NavItem }) {
  return item.Badge ? (
    <span className="shell-nav__badge">
      <item.Badge />
    </span>
  ) : null;
}

export function Shell({ children, navItems }: { children: ReactNode; navItems?: NavItem[] }) {
  const auth = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const role = auth.user?.role;
  const nav = useMemo(() => navForRole(role, navItems ?? allNav), [role, navItems]);
  const current = activeNavItem(location.pathname, nav);
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const tabs = role === 'SECURITY';

  useEffect(() => setMenuOpen(false), [location.pathname]);

  // Expose the bottom tab bar height so module fixed action bars / toasts can sit above it.
  useEffect(() => {
    const root = document.documentElement;
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia(BOTTOM_NAV_QUERY) : null;
    const apply = () => root.style.setProperty('--shell-bottom-nav-height', tabs && mq?.matches ? BOTTOM_NAV_HEIGHT : '0px');
    apply();
    mq?.addEventListener?.('change', apply);
    return () => {
      mq?.removeEventListener?.('change', apply);
      root.style.setProperty('--shell-bottom-nav-height', '0px');
    };
  }, [tabs]);

  async function logout() {
    setLoggingOut(true);
    try {
      await api.post('/auth/logout');
    } catch {
      // Session may already be gone; clear locally anyway.
    } finally {
      auth.clear();
      setLoggingOut(false);
      navigate('/login', { replace: true });
    }
  }

  return (
    <div className={`shell${tabs ? ' shell--tabs' : ''}${menuOpen ? ' shell--menu-open' : ''}`}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="shell-header">
        {!tabs ? (
          <button
            type="button"
            className="shell-header__menu"
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={menuOpen}
            aria-controls="shell-nav"
            onClick={() => setMenuOpen((v) => !v)}
          >
            <span aria-hidden="true">☰</span>
          </button>
        ) : null}
        <NavLink to={auth.me?.landingPath ?? '/'} className="shell-header__brand">
          <span className="shell-header__logo" aria-hidden="true">
            CI
          </span>
          <span className="shell-header__name">{APP_NAME}</span>
        </NavLink>
        {current ? <span className="shell-header__title">{current.label}</span> : null}
        <span className="shell-header__spacer" />
        {auth.user ? (
          <span className="shell-header__user">
            <span className="shell-header__username" title={auth.user.email}>
              {auth.user.name}
            </span>
            <RoleBadge role={auth.user.role} />
          </span>
        ) : null}
        <Button size="sm" variant="ghost" className="shell-header__logout" onClick={logout} loading={loggingOut}>
          Log out
        </Button>
      </header>
      <div className="shell-body">
        <nav id="shell-nav" className="shell-nav" aria-label="Main">
          {nav.map((n) => (
            <NavLink
              key={n.path}
              to={n.path}
              end
              aria-current={current?.path === n.path ? 'page' : undefined}
              // Only the best (longest-prefix) match is active, so a parent like /security isn't lit on sub-routes.
              className={() => `shell-nav__item${current?.path === n.path ? ' active' : ''}`}
            >
              {n.icon ? (
                <span className="shell-nav__icon" aria-hidden="true">
                  {n.icon}
                </span>
              ) : null}
              <span className="shell-nav__label">{n.label}</span>
              <NavBadge item={n} />
            </NavLink>
          ))}
        </nav>
        {menuOpen ? <div className="shell-scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" /> : null}
        <main id="main" className="shell-main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}

function Home() {
  const auth = useAuth();
  if (auth.status === 'loading') return <FullPageLoading />;
  if (auth.status !== 'authenticated') return <Navigate to="/login" replace />;
  const landing = auth.me?.landingPath;
  // If the landing module isn't built yet, avoid a redirect loop.
  if (!landing || landing === '/') return <Shell><NotFoundPage /></Shell>;
  return <Navigate to={landing} replace />;
}

function CatchAll() {
  const auth = useAuth();
  const location = useLocation();
  if (auth.status === 'loading') return <FullPageLoading />;
  if (auth.status !== 'authenticated') {
    return location.pathname.startsWith('/login') ? <NotFoundPage /> : <Navigate to={loginUrl(location)} replace />;
  }
  return (
    <Shell>
      <NotFoundPage />
    </Shell>
  );
}

export function AppRoutes({ routes = allRoutes }: { routes?: ModuleRoute[] }) {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      {routes.map((r) => (
        <Route
          key={r.path}
          path={r.path}
          element={<Guard route={r}>{r.layout === 'none' || r.public ? r.element : <Shell>{r.element}</Shell>}</Guard>}
        />
      ))}
      <Route path="*" element={<CatchAll />} />
    </Routes>
  );
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </AuthProvider>
  );
}
