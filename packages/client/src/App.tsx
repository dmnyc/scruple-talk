import React, { useCallback, useEffect, useState } from 'react';
import { AuthModal } from './components/AuthModal';
import { Footer } from './components/Footer';
import { Header } from './components/Header';
import { NewTopicModal } from './components/NewTopicModal';
import { PreferencesModal } from './components/PreferencesModal';
import { CategoryPage } from './pages/CategoryPage';
import { ForumIndexPage } from './pages/ForumIndexPage';
import { LatestTopicsPage } from './pages/LatestTopicsPage';
import { LeaderboardPage } from './pages/LeaderboardPage';
import { MessagesPage } from './pages/MessagesPage';
import { PaywallPage } from './pages/PaywallPage';
import { ProfilePage } from './pages/ProfilePage';
import { TopicPage } from './pages/TopicPage';
import { AuthProvider } from './state/AuthContext';
import { ConfigProvider } from './state/ConfigContext';
import { ForumProvider } from './state/ForumContext';
import { MessagesProvider } from './state/MessagesContext';
import { NotificationsProvider } from './state/NotificationsContext';
import { PreferencesProvider } from './state/PreferencesContext';
import { RelayProvider } from './state/RelayContext';
import { ThemeProvider } from './state/ThemeContext';

type RouteMatch =
  | { view: 'index' }
  | { view: 'latest' }
  | { view: 'leaderboards' }
  | { view: 'access' }
  | { view: 'category'; slug: string }
  | { view: 'topic'; topicId: string }
  | { view: 'profile'; pubkeyParam: string }
  | { view: 'messages'; peerPubkeyParam?: string };

function readCurrentPath(): string {
  if (typeof window === 'undefined') return '/';
  if (window.location.hash === '#pay' || window.location.hash === '#/access') {
    return '/access';
  }
  return window.location.pathname || '/';
}

function matchRoute(path: string): RouteMatch {
  const clean = path.replace(/\/+$/, '') || '/';
  if (clean === '/' || clean === '/forums') return { view: 'index' };
  if (clean === '/latest') return { view: 'latest' };
  if (clean === '/leaderboards' || clean === '/leaderboard') return { view: 'leaderboards' };
  if (clean === '/access' || clean === '/pay') return { view: 'access' };

  const catMatch = clean.match(/^\/(?:c|forum)\/([^/]+)$/);
  if (catMatch) {
    return { view: 'category', slug: decodeURIComponent(catMatch[1]) };
  }

  const topicMatch = clean.match(/^\/(?:t|topic)\/([^/]+)$/);
  if (topicMatch) {
    return { view: 'topic', topicId: decodeURIComponent(topicMatch[1]) };
  }

  const profileMatch = clean.match(/^\/(?:u|p|people)\/([^/]+)$/);
  if (profileMatch) {
    return { view: 'profile', pubkeyParam: decodeURIComponent(profileMatch[1]) };
  }

  if (clean === '/messages') {
    return { view: 'messages' };
  }

  const dmMatch = clean.match(/^\/messages\/([^/]+)$/);
  if (dmMatch) {
    return { view: 'messages', peerPubkeyParam: decodeURIComponent(dmMatch[1]) };
  }

  return { view: 'index' };
}

const AppShell: React.FC = () => {
  const [path, setPath] = useState<string>(() => readCurrentPath());
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [prefsModalOpen, setPrefsModalOpen] = useState(false);
  const [newTopicCategory, setNewTopicCategory] = useState<string | null>(null);

  const navigate = useCallback((nextPath: string) => {
    const normalized = nextPath.startsWith('/') ? nextPath : `/${nextPath}`;
    if (typeof window !== 'undefined' && window.location.pathname !== normalized) {
      window.history.pushState(null, '', normalized);
    }
    setPath(normalized);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    }
  }, []);

  useEffect(() => {
    const onPop = () => setPath(readCurrentPath());
    window.addEventListener('popstate', onPop);
    window.addEventListener('hashchange', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onPop);
    };
  }, []);

  const route = matchRoute(path);

  return (
    <div className="app-shell">
      <Header
        currentPath={path}
        onNavigate={navigate}
        onOpenAuth={() => setAuthModalOpen(true)}
        onOpenPreferences={() => setPrefsModalOpen(true)}
      />

      <main id="main-content" className="app-main">
        {route.view === 'index' && (
          <ForumIndexPage
            onNavigate={navigate}
            onOpenNewTopic={(slug) => setNewTopicCategory(slug ?? 'general-discussion')}
          />
        )}

        {route.view === 'latest' && (
          <LatestTopicsPage
            onNavigate={navigate}
            onOpenAuth={() => setAuthModalOpen(true)}
            onOpenNewTopic={() => setNewTopicCategory('general-discussion')}
          />
        )}

        {route.view === 'leaderboards' && (
          <LeaderboardPage
            onNavigate={navigate}
            onOpenAuth={() => setAuthModalOpen(true)}
          />
        )}

        {route.view === 'category' && (
          <CategoryPage
            slug={route.slug}
            onNavigate={navigate}
            onOpenAuth={() => setAuthModalOpen(true)}
            onOpenNewTopic={(slug) => setNewTopicCategory(slug)}
          />
        )}

        {route.view === 'topic' && (
          <TopicPage
            topicId={route.topicId}
            onNavigate={navigate}
            onOpenAuth={() => setAuthModalOpen(true)}
          />
        )}

        {route.view === 'profile' && (
          <ProfilePage
            pubkeyParam={route.pubkeyParam}
            onNavigate={navigate}
            onOpenAuth={() => setAuthModalOpen(true)}
          />
        )}

        {route.view === 'messages' && (
          <MessagesPage
            peerPubkeyParam={route.peerPubkeyParam}
            onNavigate={navigate}
            onOpenAuth={() => setAuthModalOpen(true)}
          />
        )}

        {route.view === 'access' && <PaywallPage onNavigate={navigate} />}
      </main>

      <Footer onNavigate={navigate} />

      <AuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onOpenAccess={() => navigate('/access')}
      />

      <PreferencesModal open={prefsModalOpen} onClose={() => setPrefsModalOpen(false)} />

      <NewTopicModal
        open={newTopicCategory !== null}
        defaultCategorySlug={newTopicCategory ?? undefined}
        onClose={() => setNewTopicCategory(null)}
        onCreated={(topicId) => navigate(`/t/${topicId}`)}
      />
    </div>
  );
};

export const App: React.FC = () => (
  <ThemeProvider>
    <PreferencesProvider>
      <ConfigProvider>
        <AuthProvider>
          <RelayProvider>
            <ForumProvider>
              <MessagesProvider>
                <NotificationsProvider>
                  <AppShell />
                </NotificationsProvider>
              </MessagesProvider>
            </ForumProvider>
          </RelayProvider>
        </AuthProvider>
      </ConfigProvider>
    </PreferencesProvider>
  </ThemeProvider>
);

export default App;
