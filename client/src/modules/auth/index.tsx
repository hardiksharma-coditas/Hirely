// Client module: auth (M1) — login, logout, change password, Admin users + settings, 403 page.
import { ForbiddenPage } from '../../app/ui';
import type { ClientModule } from '../../core/types';
import { ChangePasswordPage } from './ChangePasswordPage';
import { LoginPage } from './LoginPage';
import { SettingsPage } from './SettingsPage';
import { UserCreatePage, UserDetailPage } from './UserEditPage';
import { UsersListPage } from './UsersListPage';
import { LogoutPage } from './useLogout';

export { LogoutButton, useLogout } from './useLogout';

export const module: ClientModule = {
  routes: [
    { path: '/login', element: <LoginPage />, public: true, layout: 'none' },
    { path: '/logout', element: <LogoutPage />, public: true, layout: 'none' },
    // Any logged-in user. The shell's Guard forces this route while must_change_password is set.
    { path: '/account/password', element: <ChangePasswordPage /> },
    { path: '/forbidden', element: <ForbiddenPage /> },
    { path: '/admin/users', element: <UsersListPage />, permission: 'users.manage' },
    { path: '/admin/users/new', element: <UserCreatePage />, permission: 'users.manage' },
    { path: '/admin/users/:id', element: <UserDetailPage />, permission: 'users.manage' },
    { path: '/admin/settings', element: <SettingsPage />, permission: 'settings.manage' },
  ],
  navItems: [
    { label: 'Users', path: '/admin/users', roles: ['ADMIN'], order: 20, icon: '👥' },
    { label: 'Settings', path: '/admin/settings', roles: ['ADMIN'], order: 85, icon: '⚙' },
    { label: 'Change password', path: '/account/password', roles: ['ADMIN', 'HR', 'INTERVIEWER', 'SECURITY'], order: 99, icon: '🔑' },
  ],
};
