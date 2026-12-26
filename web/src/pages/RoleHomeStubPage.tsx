import { Layout } from '../components/Layout';
import { EmptyState } from '../components/StateViews';
import { useAuth } from '../hooks/useAuth';

export function RoleHomeStubPage({ roleLabel }: { roleLabel: string }) {
  const { user } = useAuth();
  return (
    <Layout>
      <div className="page-header">
        <h1>{roleLabel} Dashboard</h1>
      </div>
      <EmptyState
        title={`Signed in as ${user?.name ?? roleLabel}`}
        description="The restaurant queue, rider home, and admin console arrive in Phase 8b."
      />
    </Layout>
  );
}
