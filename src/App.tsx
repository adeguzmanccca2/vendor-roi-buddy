import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from 'next-themes';
import { ThemeToggle, THEME_STORAGE_KEY } from '@/components/ThemeToggle';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { Toaster as Sonner } from '@/components/ui/sonner';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AuthProvider } from '@/hooks/useAuth';
import { ActiveOrgProvider } from '@/hooks/useActiveOrg';
import ProtectedRoute from '@/components/ProtectedRoute';
import AppLayout from '@/components/AppLayout';
import RoleRouter from '@/components/RoleRouter';
import AuthPage from '@/pages/Auth';
import ResetPasswordPage from '@/pages/ResetPassword';
import VendorsPage from '@/pages/Vendors';
import LeadsPage from '@/pages/Leads';
import UploadPage from '@/pages/Upload';
import SalesUploadPage from '@/pages/SalesUpload';
import SalesDedupCleanupPage from '@/pages/SalesDedupCleanup';
import ImportLogsPage from '@/pages/ImportLogs';
import LeadDuplicatesPage from '@/pages/LeadDuplicates';
import SalesPage from '@/pages/Sales';
import LikelyToBuyPage from '@/pages/LikelyToBuy';
import AttributionPage from '@/pages/Attribution';
import FixAttributionPage from '@/pages/FixAttribution';
import AttributionDryRunPage from '@/pages/AttributionDryRun';
import SourceRulesPage from '@/pages/SourceRules';
import InventoryPage from '@/pages/Inventory';
import InventoryUploadPage from '@/pages/InventoryUpload';
import AdminOverview from '@/pages/admin/AdminOverview';
import AdminUsers from '@/pages/admin/AdminUsers';
import AcceptInvite from '@/pages/AcceptInvite';
import PortalOverview from '@/pages/admin/portal/PortalOverview';
import DealershipsList from '@/pages/admin/portal/DealershipsList';
import DealershipNew from '@/pages/admin/portal/DealershipNew';
import DealershipDetail from '@/pages/admin/portal/DealershipDetail';
import DealershipEdit from '@/pages/admin/portal/DealershipEdit';
import DmsImportLogs from '@/pages/admin/portal/DmsImportLogs';
import IntegrationsPage from '@/pages/Integrations';
import ProfilePage from '@/pages/Profile';
import ReportsPage from '@/pages/Reports';
import NotFound from '@/pages/NotFound';

const queryClient = new QueryClient();

const App = () => (
  <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} storageKey={THEME_STORAGE_KEY} disableTransitionOnChange>
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <ThemeToggle />
      <BrowserRouter>
        <AuthProvider>
          <ActiveOrgProvider>
            <Routes>
              <Route path="/auth" element={<AuthPage />} />
              <Route path="/reset-password" element={<ResetPasswordPage />} />
              <Route path="/accept-invite" element={<AcceptInvite />} />

              <Route
                path="/"
                element={
                  <ProtectedRoute>
                    <AppLayout><RoleRouter /></AppLayout>
                  </ProtectedRoute>
                }
              />

              <Route
                path="/vendors"
                element={
                  <ProtectedRoute>
                    <AppLayout><VendorsPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/leads"
                element={
                  <ProtectedRoute>
                    <AppLayout><LeadsPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/upload"
                element={
                  <ProtectedRoute>
                    <AppLayout><UploadPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/sales"
                element={
                  <ProtectedRoute>
                    <AppLayout><SalesPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/sales/upload"
                element={
                  <ProtectedRoute>
                    <AppLayout><SalesUploadPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/sales/dedup-cleanup"
                element={
                  <ProtectedRoute>
                    <AppLayout><SalesDedupCleanupPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/sales/import-logs"
                element={
                  <ProtectedRoute>
                    <AppLayout><ImportLogsPage target="sales" /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/leads/duplicates"
                element={
                  <ProtectedRoute>
                    <AppLayout><LeadDuplicatesPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/leads/import-logs"
                element={
                  <ProtectedRoute>
                    <AppLayout><ImportLogsPage target="leads" /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/likely-to-buy"
                element={
                  <ProtectedRoute>
                    <AppLayout><LikelyToBuyPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/attribution"
                element={
                  <ProtectedRoute>
                    <AppLayout><AttributionPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/attribution/fix"
                element={
                  <ProtectedRoute>
                    <AppLayout><FixAttributionPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/attribution/dry-run"
                element={
                  <ProtectedRoute>
                    <AppLayout><AttributionDryRunPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/source-rules"
                element={
                  <ProtectedRoute>
                    <AppLayout><SourceRulesPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/inventory"
                element={
                  <ProtectedRoute>
                    <AppLayout><InventoryPage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/inventory/upload"
                element={
                  <ProtectedRoute>
                    <AppLayout><InventoryUploadPage /></AppLayout>
                  </ProtectedRoute>
                }
              />

              <Route
                path="/admin"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><AdminOverview /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/portal"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><PortalOverview /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/portal/dealerships"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><DealershipsList /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/portal/dealerships/new"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><DealershipNew /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/portal/dealerships/:id"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><DealershipDetail /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/portal/dealerships/:id/edit"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><DealershipEdit /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/portal/dms-logs"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><DmsImportLogs /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin/users"
                element={
                  <ProtectedRoute requireRole="admin">
                    <AppLayout><AdminUsers /></AppLayout>
                  </ProtectedRoute>
                }
              />

              <Route
                path="/profile"
                element={
                  <ProtectedRoute>
                    <AppLayout><ProfilePage /></AppLayout>
                  </ProtectedRoute>
                }
              />
              <Route
                path="/integrations"
                element={
                  <ProtectedRoute>
                    <AppLayout><IntegrationsPage /></AppLayout>
                  </ProtectedRoute>
                }
              />

              <Route
                path="/reports"
                element={
                  <ProtectedRoute>
                    <AppLayout><AttributionPage /></AppLayout>
                  </ProtectedRoute>
                }
              />

              <Route path="*" element={<NotFound />} />
            </Routes>
          </ActiveOrgProvider>
        </AuthProvider>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
  </ThemeProvider>
);

export default App;
