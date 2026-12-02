import { Routes, Route, useParams } from "react-router";
import Home             from "./pages/Home.jsx";
import Game             from "./pages/Game.jsx";
import Profile          from "./pages/Profile.jsx";
import Leaderboard      from "./pages/Leaderboard.jsx";
import AuthCallback     from "./pages/AuthCallback.jsx";
import Tournaments      from "./pages/Tournaments.jsx";
import TournamentDetail from "./pages/TournamentDetail.jsx";
import Rules            from "./pages/Rules.jsx";

// Keyed on the room id, so going from one game to another (e.g. "Play
// again") mounts a fresh Game with its own socket, guest token and state.
function GameRoute() {
  const { roomId } = useParams();
  return <Game key={roomId} />;
}

export default function App() {
  return (
    <Routes>
      <Route path="/"                    element={<Home />} />
      <Route path="/game/:roomId"        element={<GameRoute />} />
      <Route path="/profile"             element={<Profile />} />
      <Route path="/leaderboard"         element={<Leaderboard />} />
      <Route path="/auth/callback"       element={<AuthCallback />} />
      <Route path="/tournaments"         element={<Tournaments />} />
      <Route path="/tournaments/:id"     element={<TournamentDetail />} />
      <Route path="/rules"               element={<Rules />} />
    </Routes>
  );
}
