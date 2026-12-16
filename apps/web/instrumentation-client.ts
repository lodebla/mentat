import { rememberWorkspaceHash } from './app/workspace-nav';

// Next can write its initial URL after a same-document navigation but before the dashboard mounts.
if (window.location.pathname === '/') window.addEventListener('popstate', rememberWorkspaceHash);
