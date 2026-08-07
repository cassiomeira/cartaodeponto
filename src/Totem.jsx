import React, { useState, useEffect, useRef, useCallback } from 'react';
import { initializeApp } from 'firebase/app';
import {
  getAuth,
  signInAnonymously,
  onAuthStateChanged,
  signInWithCustomToken
} from 'firebase/auth';
import {
  getFirestore,
  collection,
  addDoc,
  query,
  where,
  getDocs,
  orderBy,
  serverTimestamp,
  updateDoc,
  doc,
  Timestamp
} from 'firebase/firestore';
import * as faceapi from 'face-api.js';

// --- CONFIGURAÇÃO FIREBASE ---
const firebaseConfig = {
  apiKey: "AIzaSyBM3h7T1Z_rSJfZRBhD71JHYJW7LweOHqc",
  authDomain: "cartao-de-ponto-5e801.firebaseapp.com",
  projectId: "cartao-de-ponto-5e801",
  storageBucket: "cartao-de-ponto-5e801.firebasestorage.app",
  messagingSenderId: "500861704454",
  appId: "1:500861704454:web:ac2fa633223078ff15e687",
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const appId = "cartao-de-ponto-5e801";

// --- LABELS DE TIPO DE PONTO ---
const PUNCH_LABELS = {
  entrada: { label: 'ENTRADA', color: 'bg-green-500', emoji: '🟢' },
  saida_almoco: { label: 'SAÍDA ALMOÇO', color: 'bg-yellow-500', emoji: '🍽️' },
  volta_almoco: { label: 'VOLTA ALMOÇO', color: 'bg-blue-500', emoji: '🔵' },
  saida: { label: 'SAÍDA', color: 'bg-red-500', emoji: '🔴' },
  extra_start: { label: 'ENTRADA EXTRA', color: 'bg-purple-500', emoji: '🟣' },
};

const formatTime = (date) => {
  if (!date) return '--:--';
  return new Date(date).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

const getDateFromTimestamp = (timestamp) => {
  if (!timestamp) return null;
  if (timestamp.toDate) return timestamp.toDate();
  if (timestamp instanceof Date) return timestamp;
  if (typeof timestamp === 'string') return new Date(timestamp);
  return null;
};

// Mesma lógica do App.jsx
const getNextAction = (todayPunches) => {
  const validTypes = ['entrada', 'saida_almoco', 'volta_almoco', 'saida', 'lunch_offline', 'auto_lunch', 'justificativa_hora_extra'];
  const filtered = todayPunches
    .filter(p => validTypes.includes(p.type))
    .sort((a, b) => {
      const ta = getDateFromTimestamp(a.timestamp);
      const tb = getDateFromTimestamp(b.timestamp);
      return (ta?.getTime() || 0) - (tb?.getTime() || 0);
    });

  const lastPunch = filtered.length > 0 ? filtered[filtered.length - 1] : null;

  if (!lastPunch) return 'entrada';

  if (lastPunch.type === 'lunch_offline' || lastPunch.type === 'auto_lunch') return 'saida';

  if (lastPunch.type === 'entrada') {
    const hasOfflineLunch = filtered.some(p => p.type === 'lunch_offline' || p.type === 'auto_lunch');
    if (hasOfflineLunch) return 'saida';
    return 'saida_almoco';
  }

  if (lastPunch.type === 'saida_almoco') return 'volta_almoco';
  if (lastPunch.type === 'volta_almoco') return 'saida';
  if (lastPunch.type === 'justificativa_hora_extra') return 'saida';
  if (lastPunch.type === 'saida') return 'extra_start';
  return 'entrada';
};

export default function Totem() {
  const [authReady, setAuthReady] = useState(false);
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [loadingModels, setLoadingModels] = useState(true);
  const [users, setUsers] = useState([]);

  const [phase, setPhase] = useState('idle'); // idle, scanning, recognized, punched, error, no_face
  const [recognizedUser, setRecognizedUser] = useState(null);
  const [nextPunchType, setNextPunchType] = useState(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [clock, setClock] = useState(new Date());

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const scanningRef = useRef(false);
  const idleTimerRef = useRef(null);

  // Relógio
  useEffect(() => {
    const t = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  // Firebase auth
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      if (user) {
        setAuthReady(true);
      } else {
        try {
          if (typeof __initial_auth_token !== 'undefined') {
            await signInWithCustomToken(auth, __initial_auth_token);
          } else {
            await signInAnonymously(auth);
          }
        } catch (e) {
          await signInAnonymously(auth);
        }
      }
    });
    return () => unsub();
  }, []);

  // Carregar modelos face-api (sequencial para não travar o browser)
  useEffect(() => {
    const loadModels = async () => {
      try {
        const MODEL_URL = '/models';
        await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
        await faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL);
        await faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL);
        setModelsLoaded(true);
      } catch (e) {
        console.error('Erro ao carregar modelos faciais:', e);
        setStatusMsg('Erro ao carregar modelos. Recarregue a página.');
      } finally {
        setLoadingModels(false);
      }
    };
    loadModels();
  }, []);

  // Carregar usuários com face cadastrada
  const loadUsers = useCallback(async () => {
    if (!authReady) return;
    try {
      const usersRef = collection(db, 'artifacts', appId, 'public', 'data', 'users');
      const snap = await getDocs(usersRef);
      const all = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(u => u.role === 'tech' && u.faceDescriptor && u.active !== false);
      setUsers(all);
    } catch (e) {
      console.error('Erro ao carregar usuários:', e);
    }
  }, [authReady]);

  useEffect(() => { loadUsers(); }, [loadUsers]);

  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 480, facingMode: 'user' }
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      return true;
    } catch (e) {
      console.error('Erro ao acessar câmera:', e);
      setStatusMsg('Erro ao acessar a câmera. Verifique as permissões.');
      setPhase('error');
      return false;
    }
  };

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
      streamRef.current = null;
    }
    scanningRef.current = false;
  };

  const resetToIdle = useCallback(() => {
    stopCamera();
    setPhase('idle');
    setRecognizedUser(null);
    setNextPunchType(null);
    setStatusMsg('');
  }, []);

  const scheduleIdleReturn = useCallback((ms = 5000) => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(resetToIdle, ms);
  }, [resetToIdle]);

  useEffect(() => {
    return () => {
      stopCamera();
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    };
  }, []);

  const handleStartScan = async () => {
    if (!modelsLoaded) return;
    await loadUsers();
    setPhase('scanning');
    setStatusMsg('Posicione seu rosto na câmera...');
    setRecognizedUser(null);

    const cameraOk = await startCamera();
    if (!cameraOk) return;

    scanningRef.current = true;

    // Aguarda o vídeo carregar
    const video = videoRef.current;
    if (!video) return;

    video.onloadeddata = () => {
      runDetection();
    };
  };

  const runDetection = async () => {
    const video = videoRef.current;
    if (!video || !scanningRef.current) return;

    let attempts = 0;
    const maxAttempts = 50; // ~15s de tentativas
    let stableCount = 0;
    const requiredStable = 3; // precisa de 3 detecções consecutivas estáveis
    let lastDescriptor = null;

    const detect = async () => {
      if (!scanningRef.current || !video || video.readyState < 2) return;

      attempts++;

      const detection = await faceapi
        .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ scoreThreshold: 0.6 }))
        .withFaceLandmarks()
        .withFaceDescriptor();

      if (detection) {
        if (lastDescriptor) {
          const distance = faceapi.euclideanDistance(lastDescriptor, detection.descriptor);
          if (distance < 0.35) {
            stableCount++;
            setStatusMsg(`Analisando rosto... (${stableCount}/${requiredStable})`);
          } else {
            stableCount = 1;
            setStatusMsg('Mantenha o rosto parado...');
          }
        } else {
          stableCount = 1;
          setStatusMsg('Rosto detectado, mantenha a posição...');
        }
        lastDescriptor = Array.from(detection.descriptor);

        if (stableCount >= requiredStable) {
          scanningRef.current = false;
          setStatusMsg('Rosto capturado! Identificando...');
          await matchFace(detection.descriptor);
          return;
        }
      } else {
        stableCount = 0;
        lastDescriptor = null;
        if (attempts > 5) {
          setStatusMsg('Posicione seu rosto na câmera...');
        }
      }

      if (attempts >= maxAttempts) {
        scanningRef.current = false;
        setPhase('no_face');
        setStatusMsg('Nenhum rosto detectado. Tente novamente.');
        stopCamera();
        scheduleIdleReturn(4000);
        return;
      }

      if (scanningRef.current) {
        setTimeout(detect, 300);
      }
    };

    detect();
  };

  const matchFace = async (descriptor) => {
    if (users.length === 0) {
      setPhase('error');
      setStatusMsg('Nenhum técnico com rosto cadastrado.');
      stopCamera();
      scheduleIdleReturn(4000);
      return;
    }

    const labeledDescriptors = users
      .map(u => {
        try {
          const desc = new Float32Array(u.faceDescriptor);
          return new faceapi.LabeledFaceDescriptors(u.id, [desc]);
        } catch { return null; }
      })
      .filter(Boolean);

    if (labeledDescriptors.length === 0) {
      setPhase('error');
      setStatusMsg('Nenhum descritor facial válido encontrado.');
      stopCamera();
      scheduleIdleReturn(4000);
      return;
    }

    const matcher = new faceapi.FaceMatcher(labeledDescriptors, 0.55);
    const match = matcher.findBestMatch(descriptor);

    if (match.label === 'unknown') {
      setPhase('no_face');
      setStatusMsg('Rosto não reconhecido. Cadastre-se com o gestor.');
      stopCamera();
      scheduleIdleReturn(4000);
      return;
    }

    const matchedUser = users.find(u => u.id === match.label);
    if (!matchedUser) {
      setPhase('error');
      setStatusMsg('Erro interno ao identificar usuário.');
      stopCamera();
      scheduleIdleReturn(4000);
      return;
    }

    // Buscar pontos de hoje para determinar próxima ação
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const punchesRef = collection(db, 'artifacts', appId, 'public', 'data', 'punches');
    const q = query(
      punchesRef,
      where('userEmail', '==', matchedUser.email),
      where('timestamp', '>=', Timestamp.fromDate(todayStart)),
      orderBy('timestamp', 'asc')
    );

    const snap = await getDocs(q);
    const todayPunches = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const action = getNextAction(todayPunches);

    setRecognizedUser(matchedUser);
    setNextPunchType(action);
    setPhase('recognized');
    setStatusMsg('');
    stopCamera();

    // Registra automaticamente após 2s
    setTimeout(() => {
      registerPunch(matchedUser, action);
    }, 2000);
  };

  const registerPunch = async (user, punchType) => {
    const type = punchType === 'extra_start' ? 'entrada' : punchType;

    try {
      const punchData = {
        userId: user.id,
        userEmail: user.email,
        userName: user.name,
        type: type,
        timestamp: serverTimestamp(),
        location: null,
        device: 'Totem Facial',
      };

      await addDoc(collection(db, 'artifacts', appId, 'public', 'data', 'punches'), punchData);

      // Atualiza status do usuário
      updateDoc(doc(db, 'artifacts', appId, 'public', 'data', 'users', user.id), {
        lastAction: type,
        lastActionTime: serverTimestamp(),
      }).catch(() => {});

      setPhase('punched');
      scheduleIdleReturn(4000);
    } catch (e) {
      console.error('Erro ao registrar ponto:', e);
      setPhase('error');
      setStatusMsg('Erro ao registrar ponto: ' + e.message);
      scheduleIdleReturn(5000);
    }
  };

  // --- TELA DE LOADING ---
  if (loadingModels || !authReady) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-900 via-blue-800 to-blue-950 flex items-center justify-center">
        <div className="text-center text-white">
          {statusMsg ? (
            <>
              <div className="w-16 h-16 mx-auto mb-6 bg-red-500/30 rounded-full flex items-center justify-center border-2 border-red-400">
                <svg xmlns="http://www.w3.org/2000/svg" className="w-10 h-10 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
                </svg>
              </div>
              <h2 className="text-xl font-bold text-red-300 mb-4">{statusMsg}</h2>
              <button onClick={() => window.location.reload()} className="bg-white/10 text-white font-bold px-8 py-3 rounded-xl hover:bg-white/20 transition-all">
                Recarregar Página
              </button>
            </>
          ) : (
            <>
              <div className="animate-spin h-16 w-16 border-4 border-white border-t-transparent rounded-full mx-auto mb-6"></div>
              <h2 className="text-2xl font-bold">Carregando Reconhecimento Facial...</h2>
              <p className="text-blue-200 mt-2">Preparando modelos de IA (primeira vez pode levar até 30s)</p>
            </>
          )}
        </div>
      </div>
    );
  }

  // --- TELA PRINCIPAL ---
  const punchInfo = nextPunchType ? (PUNCH_LABELS[nextPunchType] || PUNCH_LABELS.entrada) : null;

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-900 via-blue-800 to-blue-950 flex flex-col items-center justify-center p-6 select-none">
      {/* Relógio */}
      <div className="absolute top-6 right-8 text-right">
        <div className="text-5xl font-mono font-bold text-white tracking-wider">
          {clock.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
        </div>
        <div className="text-blue-200 text-lg mt-1">
          {clock.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' })}
        </div>
      </div>

      {/* Logo / Título */}
      <div className="absolute top-6 left-8">
        <h1 className="text-3xl font-bold text-white">Netcar Ponto</h1>
        <p className="text-blue-300 text-sm">Registro por Reconhecimento Facial</p>
      </div>

      {/* IDLE */}
      {phase === 'idle' && (
        <div className="text-center animate-in fade-in duration-500">
          <div className="w-40 h-40 mx-auto mb-8 bg-white/10 rounded-full flex items-center justify-center border-4 border-white/30">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-24 h-24 text-white/80" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" />
            </svg>
          </div>

          <button
            onClick={handleStartScan}
            className="bg-white text-blue-900 font-bold text-2xl px-16 py-6 rounded-2xl shadow-2xl hover:bg-blue-50 active:scale-95 transition-all"
          >
            REGISTRAR PONTO
          </button>

          <p className="text-blue-300 mt-6 text-lg">
            Toque no botão e posicione seu rosto na câmera
          </p>
          <p className="text-blue-400 text-sm mt-2">
            {users.length} técnico{users.length !== 1 ? 's' : ''} com rosto cadastrado
          </p>
        </div>
      )}

      {/* SCANNING */}
      {phase === 'scanning' && (
        <div className="text-center animate-in fade-in duration-300">
          <div className="relative mx-auto w-80 h-60 rounded-2xl overflow-hidden border-4 border-blue-400 shadow-2xl">
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              className="w-full h-full object-cover mirror"
              style={{ transform: 'scaleX(-1)' }}
            />
            <div className="absolute inset-0 border-[3px] border-dashed border-white/50 rounded-2xl pointer-events-none animate-pulse" />
          </div>
          <canvas ref={canvasRef} className="hidden" />

          <div className="mt-6 flex items-center justify-center gap-3">
            <div className="animate-spin h-6 w-6 border-3 border-white border-t-transparent rounded-full"></div>
            <p className="text-white text-xl font-semibold">{statusMsg}</p>
          </div>

          <button
            onClick={resetToIdle}
            className="mt-6 text-blue-300 hover:text-white transition-colors text-sm underline"
          >
            Cancelar
          </button>
        </div>
      )}

      {/* RECOGNIZED - aguardando confirmação automática */}
      {phase === 'recognized' && recognizedUser && punchInfo && (
        <div className="text-center animate-in fade-in zoom-in-95 duration-500">
          <div className="w-32 h-32 mx-auto mb-6 bg-white/20 rounded-full flex items-center justify-center border-4 border-white/40">
            <span className="text-6xl">{punchInfo.emoji}</span>
          </div>

          <h2 className="text-4xl font-bold text-white mb-2">
            Olá, {recognizedUser.name.split(' ')[0]}!
          </h2>

          <div className={`inline-block ${punchInfo.color} text-white text-2xl font-bold px-8 py-3 rounded-xl mt-4 shadow-lg`}>
            Registrando {punchInfo.label}...
          </div>

          <div className="mt-6 flex items-center justify-center gap-3">
            <div className="animate-spin h-5 w-5 border-2 border-white border-t-transparent rounded-full"></div>
            <p className="text-blue-200 text-lg">Salvando...</p>
          </div>
        </div>
      )}

      {/* PUNCHED - sucesso */}
      {phase === 'punched' && recognizedUser && punchInfo && (
        <div className="text-center animate-in fade-in zoom-in-95 duration-500">
          <div className="w-32 h-32 mx-auto mb-6 bg-green-500/30 rounded-full flex items-center justify-center border-4 border-green-400">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-20 h-20 text-green-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>

          <h2 className="text-4xl font-bold text-white mb-2">
            {recognizedUser.name.split(' ')[0]}
          </h2>

          <div className={`inline-block ${punchInfo.color} text-white text-2xl font-bold px-8 py-3 rounded-xl mt-2 shadow-lg`}>
            {punchInfo.label}
          </div>

          <p className="text-green-300 text-xl mt-4 font-semibold">
            Ponto registrado com sucesso!
          </p>

          <p className="text-blue-200 text-lg mt-2">
            {formatTime(new Date())}
          </p>
        </div>
      )}

      {/* NO FACE / ERROR */}
      {(phase === 'no_face' || phase === 'error') && (
        <div className="text-center animate-in fade-in duration-300">
          <div className="w-32 h-32 mx-auto mb-6 bg-red-500/30 rounded-full flex items-center justify-center border-4 border-red-400">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-20 h-20 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
            </svg>
          </div>

          <h2 className="text-3xl font-bold text-red-300 mb-4">{statusMsg}</h2>

          <button
            onClick={resetToIdle}
            className="bg-white/10 text-white font-bold text-lg px-10 py-4 rounded-xl hover:bg-white/20 transition-all mt-4"
          >
            Tentar Novamente
          </button>
        </div>
      )}

      {/* Footer */}
      <div className="absolute bottom-4 text-blue-400 text-xs">
        Totem de Ponto Facial &bull; Netcar
      </div>
    </div>
  );
}
