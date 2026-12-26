import 'leaflet/dist/leaflet.css';
import './styles.css';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import type { UserRole } from './api/types';
import { AuthProvider, roleHomePath, useAuth } from './hooks/useAuth';
import { CustomerOrdersPage } from './pages/CustomerOrdersPage';
import { CustomerRestaurantsPage } from './pages/CustomerRestaurantsPage';
import { CustomerTrackingPage } from './pages/CustomerTrackingPage';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { RestaurantQueuePage } from './pages/RestaurantQueuePage';
import { RiderHomePage } from './pages/RiderHomePage';
import { RoleHomeStubPage } from './pages/RoleHomeStubPage';

function RequireRole({ role, children }: { role: UserRole; children: ReactNode }) {
  const { token, user } = useAuth();
  if (!token || !user) {
    return <Navigate to="/login" replace />;
  }
  if (user.role !== role) {
    return <Navigate to={roleHomePath(user.role)} replace />;
  }
  return <>{children}</>;
}

function RootRedirect() {
  const { token, user } = useAuth();
  if (!token || !user) {
    return <Navigate to="/login" replace />;
  }
  return <Navigate to={roleHomePath(user.role)} replace />;
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<RootRedirect />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />

      <Route
        path="/customer"
        element={
          <RequireRole role="customer">
            <CustomerRestaurantsPage />
          </RequireRole>
        }
      />
      <Route
        path="/customer/orders"
        element={
          <RequireRole role="customer">
            <CustomerOrdersPage />
          </RequireRole>
        }
      />
      <Route
        path="/customer/orders/:id"
        element={
          <RequireRole role="customer">
            <CustomerTrackingPage />
          </RequireRole>
        }
      />

      <Route
        path="/restaurant"
        element={
          <RequireRole role="restaurant">
            <RestaurantQueuePage />
          </RequireRole>
        }
      />
      <Route
        path="/rider"
        element={
          <RequireRole role="rider">
            <RiderHomePage />
          </RequireRole>
        }
      />
      <Route
        path="/admin"
        element={
          <RequireRole role="admin">
            <RoleHomeStubPage roleLabel="Admin" />
          </RequireRole>
        }
      />

      <Route path="*" element={<RootRedirect />} />
    </Routes>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <BrowserRouter>
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      </BrowserRouter>
    </StrictMode>,
  );
}
