// /admin/users (ADMIN). Search, role + status filters, server-side pagination, "Add user".
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ROLES, type Role } from '../../../../shared/enums';
import { AsyncBlock, Button, Card, DateTime, EmptyState, LinkButton, PageHeader, ROLE_LABELS, RoleBadge, StatusChip, Table, useAsync, type Column } from '../../app/ui';
import { authApi, type UserSummary } from './api';
import './auth.css';

const PAGE_SIZE = 25;

export function UserStatus({ user }: { user: Pick<UserSummary, 'active' | 'locked'> }) {
  if (!user.active) return <StatusChip tone="neutral">Inactive</StatusChip>;
  if (user.locked) return <StatusChip tone="warning">Locked</StatusChip>;
  return <StatusChip tone="success">Active</StatusChip>;
}

export function UsersListPage() {
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [role, setRole] = useState<Role | ''>('');
  const [active, setActive] = useState<'' | 'true' | 'false'>('');
  const [page, setPage] = useState(1);

  // Debounce the search box.
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(search.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const state = useAsync((signal) => authApi.listUsers({ q, role, active, page, pageSize: PAGE_SIZE, sort: 'name' }, signal), [q, role, active, page]);

  const columns: Column<UserSummary>[] = [
    { key: 'name', header: 'Name', render: (u) => u.name },
    { key: 'email', header: 'Email', render: (u) => u.email },
    { key: 'role', header: 'Role', render: (u) => <RoleBadge role={u.role} /> },
    { key: 'status', header: 'Status', render: (u) => <UserStatus user={u} /> },
    { key: 'lastLoginAt', header: 'Last login', render: (u) => <DateTime value={u.lastLoginAt} fallback="Never" /> },
  ];

  return (
    <div className="auth-wide">
      <PageHeader title="Users" subtitle="Staff accounts and roles" actions={<LinkButton to="/admin/users/new" variant="primary">Add user</LinkButton>} />
      <Card>
        <div className="auth-filters" role="search">
          <div className="ui-field">
            <label htmlFor="users-q">Search</label>
            <input id="users-q" type="search" placeholder="Name or email" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="ui-field">
            <label htmlFor="users-role">Role</label>
            <select
              id="users-role"
              value={role}
              onChange={(e) => {
                setRole(e.target.value as Role | '');
                setPage(1);
              }}
            >
              <option value="">All roles</option>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABELS[r]}
                </option>
              ))}
            </select>
          </div>
          <div className="ui-field">
            <label htmlFor="users-status">Status</label>
            <select
              id="users-status"
              value={active}
              onChange={(e) => {
                setActive(e.target.value as '' | 'true' | 'false');
                setPage(1);
              }}
            >
              <option value="">Any status</option>
              <option value="true">Active</option>
              <option value="false">Inactive</option>
            </select>
          </div>
        </div>
        <AsyncBlock state={state} errorTitle="Could not load users">
          {(data) => {
            const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
            return (
              <>
                <Table
                  columns={columns}
                  rows={data.items}
                  rowKey={(u) => u.id}
                  onRowClick={(u) => navigate(`/admin/users/${u.id}`)}
                  empty={<EmptyState title="No users match these filters" />}
                  caption="Users"
                />
                <div className="auth-pager">
                  <span className="ui-muted">
                    {data.total} user{data.total === 1 ? '' : 's'} · page {data.page} of {pages}
                  </span>
                  <span className="auth-form__actions">
                    <Button size="sm" disabled={data.page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                      ◀ Previous
                    </Button>
                    <Button size="sm" disabled={data.page >= pages} onClick={() => setPage((p) => p + 1)}>
                      Next ▶
                    </Button>
                  </span>
                </div>
              </>
            );
          }}
        </AsyncBlock>
      </Card>
    </div>
  );
}
