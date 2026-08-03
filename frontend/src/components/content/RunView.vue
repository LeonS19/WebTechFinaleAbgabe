<template>
  <div class="run-view">
    <p v-if="actionError" class="run-error">{{ actionError }}</p>
    <transition name="run-notification">
      <div v-if="eventNotification" class="run-notification">{{ eventNotification }}</div>
    </transition>

    <p v-if="activeRunLoading" class="run-loading">Run wird geladen...</p>

    <div v-if="!selectedCharacter" class="character-select">
      <h3>Wähle deinen Charakter</h3>
      <div class="character-options">
        <button
          v-for="n in [1, 2, 3]"
          :key="n"
          class="character-option"
          @click="selectedCharacter = n"
        >
          <img :src="characterPreview(n)" alt="Charakter-Vorschau" />
        </button>
      </div>
    </div>

    <div v-else-if="!tagsConfirmed" class="tag-select">
      <h3>Tags auswählen (optional)</h3>
      <p class="tag-select-hint">Nur Karteikarten mit mindestens einem der ausgewählten Tags landen im Run-Deck.</p>

      <button class="tag-select-confirm" @click="tagsConfirmed = true">
        {{ selectedTags.length ? 'Weiter mit Auswahl' : 'Ohne Tag-Filter starten' }}
      </button>
      
      <div class="tag-filters" v-if="availableTags.length">
        <span
          v-for="tag in availableTags"
          :key="tag"
          class="tag-chip"
          :class="{ active: selectedTags.includes(tag) }"
          @click="toggleTag(tag)"
          >{{ tag }}</span
        >
      </div>
      <p v-else class="tag-select-hint">Keine Tags in dieser Lerngruppe vorhanden.</p>


    </div>

    <template v-else>
      <RunMapView
        v-if="phase === 'map'"
        :fields="mapFields"
        :currentPosition="currentPosition"
        :phase="mapPhase"
        @fieldSelected="onFieldSelected"
      />

      <CombatView
        v-if="phase === 'combat'"
        ref="combatViewRef"
        style="flex: 1"
        :enemy="enemyForView"
        :combatId="currentCombat?.id"
        :hand="handForView"
        :deckCount="deckCount"
        :discardCount="discardCount"
        :playerHp="playerHp"
        :playerMaxHp="playerMaxHp"
        :enemyHp="enemyHp"
        :characterId="selectedCharacter"
        :playerLevel="playerLevel"
        :username="username"
        @cardPlayed="onCardPlayed"
        @endTurn="onEndTurn"
        @runAbandoned="onAbandonRun"
      />
    </template>

  </div>
</template>

<script setup>
import { ref, computed, watch, onUnmounted } from 'vue'
import { useQuery, useMutation, useSubscription } from '@vue/apollo-composable'
import { gql } from '@apollo/client/core'
import RunMapView from './RunMapView.vue'
import CombatView from './CombatView.vue'

const selectedCharacter = ref(null)

const playerIdlePreviews = import.meta.glob('../../assets/characters/player/player_idle_*.gif', {
  eager: true,
  import: 'default',
})

const props = defineProps({
  studyGroupId: { type: String, required: true },
  username: { type: String, default: '' },
})
const emit = defineEmits(['runEnded'])

const tagsConfirmed = ref(false)
const selectedTags = ref([])

const GET_CARD_TAGS = gql`
  query GetIndexCardsForTags($studyGroupId: ID!) {
    getIndexCards(studyGroupId: $studyGroupId) {
      id
      tags
    }
  }
`

const { result: cardTagsResult } = useQuery(
  GET_CARD_TAGS,
  () => ({ studyGroupId: props.studyGroupId }),
  () => ({ enabled: !!props.studyGroupId }),
)

const availableTags = computed(() => {
  const cards = cardTagsResult.value?.getIndexCards ?? []
  return [...new Set(cards.flatMap((c) => c.tags || []))]
})

function toggleTag(tag) {
  if (selectedTags.value.includes(tag)) {
    selectedTags.value = selectedTags.value.filter((t) => t !== tag)
  } else {
    selectedTags.value.push(tag)
  }
}

// ---- Map laden ----
const GET_MAP = gql`
  query GetMap {
    getMap {
      id
      name
      fields {
        id
        position
        x
        y
        type
        nextFields
        enemies {
          id
          name
          type
          baseHealth
          baseDamage
        }
      }
    }
  }
`

const { result: mapResult } = useQuery(GET_MAP)
const mapFields = computed(() => mapResult.value?.getMap?.fields ?? [])

// ---- Aktiven Run (inkl. laufendem Kampf) beim Mounten wiederherstellen ----
// Ohne das würde ein Reload den kompletten Fortschritt "vergessen", obwohl
// server-seitig noch alles läuft — siehe getActiveRun im Backend.
const GET_ACTIVE_RUN = gql`
  query GetActiveRun($studyGroupId: ID!) {
    getActiveRun(studyGroupId: $studyGroupId) {
      id
      successful
      currentPosition
      characterId
      player {
        level
        maxHealth
        currentHealth
      }
      deck {
        id
      }
      activeCombat {
        id
        isPlayerTurn
        status
        deckCount
        discardCount
        fieldPosition
        enemyLevel
        enemy {
          name
          type
          maxHealth
          currentHealth
          baseDamage
        }
        hand {
          id
          question
          groupStats {
            totalAttempts
            correctAnswers
          }
        }
      }
    }
  }
`
const {
  result: activeRunResult,
  loading: activeRunLoading,
  error: activeRunError,
} = useQuery(
  GET_ACTIVE_RUN,
  () => ({ studyGroupId: props.studyGroupId }),
  () => ({
    enabled: !!props.studyGroupId,
    // Immer frisch vom Server holen — sonst zeigt ein Remount (z.B. nach Rückkehr
    // von der Historie) den gecachten Stand eines bereits beendeten Runs an.
    fetchPolicy: 'network-only',
  }),
)

// ---- Run-Updates in Echtzeit (z.B. bei zwei offenen Tabs, oder falls jemand
// anderes in der Gruppe den Fortschritt live mitverfolgt) ----
const ON_RUN_UPDATED = gql`
  subscription OnRunUpdated($runId: ID!) {
    onRunUpdated(runId: $runId) {
      id
      successful
      currentPosition
      player {
        level
        maxHealth
        currentHealth
      }
      deck {
        id
      }
    }
  }
`

// ---- Run starten ----
// startRun ist idempotent: existiert bereits ein aktiver Run für diesen
// User+Lerngruppe, gibt das Backend diesen unverändert zurück (mit der echten
// currentPosition) und ignoriert dabei die übergebene selectedStartFieldPosition.
// D.h. der Klick auf ein Startfeld dient bei einem bestehenden Run praktisch nur
// als "Weiter"-Klick — angezeigt wird danach trotzdem immer der korrekte Fortschritt.
const START_RUN = gql`
  mutation StartRun($studyGroupId: ID!, $selectedStartFieldPosition: Int!, $characterId: Int!, $tags: [String!]) {
    startRun(studyGroupId: $studyGroupId, selectedStartFieldPosition: $selectedStartFieldPosition, characterId: $characterId, tags: $tags) {
      id
      successful
      currentPosition
      characterId
      player {
        level
        maxHealth
        currentHealth
      }
    }
  }
`
const { mutate: startRunMutation } = useMutation(START_RUN)

const END_RUN = gql`
  mutation EndRun($runId: ID!, $successful: Boolean!) {
    endRun(runId: $runId, successful: $successful) {
      id
      successful
    }
  }
`

const { mutate: endRunMutation } = useMutation(END_RUN)

// ---- Auf der Map bewegen (jeder weitere Feld-Klick) ----
const MOVE_TO_FIELD = gql`
  mutation MoveToField($runId: ID!, $targetPosition: Int!) {
    moveToField(runId: $runId, targetPosition: $targetPosition) {
      run {
        id
        successful
        currentPosition
        player {
          level
          maxHealth
          currentHealth
        }
        deck {
          id
        }
      }
      combat {
        id
        isPlayerTurn
        status
        deckCount
        discardCount
        fieldPosition
        enemyLevel
        enemy {
          name
          type
          maxHealth
          currentHealth
          baseDamage
        }
        hand {
          id
          question
          groupStats {
            totalAttempts
            correctAnswers
          }
        }
      }
    }
  }
`
const { mutate: moveToFieldMutation } = useMutation(MOVE_TO_FIELD)

// ---- Karte im Kampf beantworten ----
// Der Server liefert jetzt den vollständig aktualisierten Kampf-Zustand direkt mit
// zurück (Hand, Gegner-HP, Status) — kein Client-seitiges Rätselraten mehr nötig.
const ANSWER_CARD = gql`
  mutation AnswerCard($runId: ID!, $cardId: ID!, $userAnswer: String!) {
    answerCard(runId: $runId, cardId: $cardId, userAnswer: $userAnswer) {
      correct
      damageDealt
      correctAnswer
      combat {
        id
        isPlayerTurn
        status
        deckCount
        discardCount
        fieldPosition
        enemyLevel
        enemy {
          name
          type
          maxHealth
          currentHealth
          baseDamage
        }
        hand {
          id
          question
          groupStats {
            totalAttempts
            correctAnswers
          }
        }
      }
      player {
        level
        maxHealth
        currentHealth
      }
    }
  }
`
const { mutate: answerCardMutation } = useMutation(ANSWER_CARD)

// ---- Runde freiwillig beenden (ohne alle Handkarten zu spielen) ----
const END_TURN = gql`
  mutation EndTurn($runId: ID!) {
    endTurn(runId: $runId) {
      combat {
        id
        isPlayerTurn
        status
        deckCount
        discardCount
        fieldPosition
        enemyLevel
        enemy {
          name
          type
          maxHealth
          currentHealth
          baseDamage
        }
        hand {
          id
          question
          groupStats {
            totalAttempts
            correctAnswers
          }
        }
      }
      player {
        level
        maxHealth
        currentHealth
      }
    }
  }
`
const { mutate: endTurnMutation } = useMutation(END_TURN)

// ---- State ----
const run = ref(null) // aktueller Run, sobald startRun geantwortet hat
const currentCombat = ref(null) // aktuelles Combat-Objekt, solange phase === 'combat'
// Reaktive Kopie der Handkarten (mit _isNew-Flag für die Fly-in-Animation),
// wird bei jeder answerCard-Antwort komplett aus dem Server-Combat übernommen.
const hand = ref([])
const phase = ref('map') // 'map' | 'combat'
const mapPhase = ref('select-start') // 'select-start' (noch kein Run) | 'select-next' (an RunMapView weitergereicht)
const combatViewRef = ref(null)
const actionError = ref(null)
const eventNotification = ref(null)
let eventNotificationTimer = null
const EVENT_NOTIFICATION_DURATION = 2200 // ms — wie lange das Popup sichtbar bleibt

function showEventNotification(text, duration = EVENT_NOTIFICATION_DURATION) {
  clearTimeout(eventNotificationTimer)
  eventNotification.value = text
  eventNotificationTimer = setTimeout(() => {
    eventNotification.value = null
  }, duration)
  return duration
}

// Muss NACH der Deklaration von `run` stehen, da die reaktiven Getter unten
// sofort beim Setup ausgeführt werden und sonst auf `run` zugreifen, bevor es existiert.
const { result: runUpdateResult } = useSubscription(
  ON_RUN_UPDATED,
  () => ({ runId: run.value?.id }),
  () => ({ enabled: !!run.value?.id }),
)

const currentPosition = computed(() => run.value?.currentPosition ?? null)
const playerHp = computed(() => run.value?.player?.currentHealth ?? 100)
const playerMaxHp = computed(() => run.value?.player?.maxHealth ?? 100)

const playerLevel = computed(() => run.value?.player?.level ?? 1)

// CombatView erwartet enemy.baseHealth (Anzeige-Prop), das Backend liefert enemy.maxHealth (CombatEnemy) — hier gemappt
const enemyForView = computed(() => {
  if (!currentCombat.value) return null
  return {
    name: currentCombat.value.enemy.name,
    baseHealth: currentCombat.value.enemy.maxHealth,
    type: currentCombat.value.enemy.type, // ← neu
    baseDamage: currentCombat.value.enemy.baseDamage,
    // "Level" des Gegners = Position des Feldes auf der Map, auf dem der Kampf ausgelöst wurde
    level: currentCombat.value.enemyLevel,
  }
})

const enemyHp = computed(() => currentCombat.value?.enemy?.currentHealth ?? 0)
const handForView = computed(() => hand.value)
const deckCount = computed(() =>
  phase.value === 'combat' ? (currentCombat.value?.deckCount ?? 0) : (run.value?.deck?.length ?? 0),
)
const discardCount = computed(() => currentCombat.value?.discardCount ?? 0)

// Sobald getActiveRun geladen hat: bestehenden Fortschritt übernehmen.
// Kommt null zurück, existiert kein aktiver Run -> Startfeld-Auswahl bleibt sichtbar.
let resumed = false
watch(
  activeRunLoading,
  (loading) => {
    if (loading || resumed) return
    if (!props.studyGroupId) return // Query war deaktiviert, noch keine studyGroupId da
    resumed = true

    if (activeRunError.value) {
      actionError.value = activeRunError.value.message ?? 'Aktiver Run konnte nicht geladen werden.'
      console.error('getActiveRun failed:', activeRunError.value)
      return
    }

    const activeRun = activeRunResult.value?.getActiveRun
    if (!activeRun) return

    run.value = activeRun
    selectedCharacter.value = activeRun.characterId
    tagsConfirmed.value = true
    mapPhase.value = 'select-next'

    if (activeRun.activeCombat) {
      // Defensiv: falls das Backend einen bereits abgeschlossenen Kampf (WON/LOST)
      // noch als "aktiv" zurückgibt (z.B. weil der Run nie offiziell beendet wurde),
      // nicht blind die Kampf-Ansicht zeigen, sondern wie ein normales Kampfende behandeln.
      if (activeRun.activeCombat.status === 'ACTIVE') {
        currentCombat.value = activeRun.activeCombat
        hand.value = currentCombat.value.hand.map((c) => ({ ...c, _isNew: false }))
        phase.value = 'combat'
      } else {
        handleCombatEnd(activeRun.activeCombat)
      }
    }
  },
  { immediate: true },
)

// Ein einzelner Kampf kann enden (WON/LOST), ohne dass der ganze Run vorbei ist —
// das Backend beendet den Run (endRunModel) nur bei Niederlage oder Boss-Sieg.
// enemy.type kennen wir schon aus der Combat-Query, brauchen also keine extra Anfrage.
function handleCombatEnd(combat) {
  if (combat.status !== 'WON' && combat.status !== 'LOST') return

  const wholeRunEnded = combat.status === 'LOST' || combat.enemy.type === 'BOSS'

  if (combat.status === 'LOST') {
    showEventNotification('Du wurdest besiegt — versuch\u2019s beim nächsten Mal!')
  } else if (combat.enemy.type === 'BOSS') {
    showEventNotification('Herzlichen Glückwunsch, du hast den Boss besiegt!')
  } else {
    showEventNotification('Du hast den Gegner besiegt!')
  }

  if (wholeRunEnded) {
    // currentCombat/hand bewusst NICHT sofort leeren: die CombatView bleibt mit dem
    // finalen Kampfzustand (besiegter Boss) sichtbar, während die Nachricht angezeigt
    // wird — sonst würde sie in der Zwischenzeit auf leere/Default-Werte zurückfallen.
    setTimeout(() => {
      currentCombat.value = null
      hand.value = []
      emit('runEnded', { successful: combat.status === 'WON' })
    }, EVENT_NOTIFICATION_DURATION)
    return
  }

  currentCombat.value = null
  hand.value = []
  phase.value = 'map'
  mapPhase.value = 'select-next'
}

// Kommt ein Update über die Subscription rein (z.B. weil der Run in einem anderen
// Tab weitergespielt wurde), Zustand übernehmen. Ist der Run dabei zu Ende gegangen,
// ohne dass wir das schon lokal über handleCombatEnd gemeldet haben, jetzt nachholen.
watch(runUpdateResult, (val) => {
  const updated = val?.onRunUpdated
  if (!updated || !run.value) return

  run.value = { ...run.value, ...updated }

  if (updated.successful !== null && phase.value !== 'combat') {
    emit('runEnded', { successful: updated.successful })
  }
})

function characterPreview(n) {
  const key = Object.keys(playerIdlePreviews).find((k) => k.endsWith(`player_idle_${n}.gif`))
  return playerIdlePreviews[key]
}

async function onFieldSelected(field) {
  actionError.value = null

  if (!props.studyGroupId) {
    actionError.value = 'Keine Lerngruppe ausgewählt — bitte Seite neu laden.'
    return
  }

  try {
    if (!run.value) {
      // Erster Klick: Startfeld wählen. Legt entweder einen neuen Run an dieser
      // Position an, oder lädt (falls schon einer läuft) den bestehenden Run
      // mit seinem echten Fortschritt — siehe Kommentar bei START_RUN oben.
      const { data } = await startRunMutation({
        studyGroupId: props.studyGroupId,
        selectedStartFieldPosition: field.position,
        characterId: selectedCharacter.value,
        tags: selectedTags.value,
      })
      run.value = data.startRun
      mapPhase.value = 'select-next'
      return
    }

    const { data } = await moveToFieldMutation({
      runId: run.value.id,
      targetPosition: field.position,
    })

    run.value = data.moveToField.run

    if (data.moveToField.combat) {
      currentCombat.value = data.moveToField.combat
      hand.value = currentCombat.value.hand.map((c) => ({ ...c, _isNew: false }))
      phase.value = 'combat'
    } else {
      if (field.type === 'HEAL') {
        showEventNotification('Du wurdest geheilt!')
      }
      mapPhase.value = 'select-next'
    }
  } catch (err) {
    actionError.value = err.message ?? 'Zug konnte nicht ausgeführt werden.'
    console.error(err)
  }
}

async function onCardPlayed({ card, answer }) {
  actionError.value = null
  let result
  const playerHpBefore = run.value?.player?.currentHealth ?? 0

  try {
    const { data } = await answerCardMutation({
      runId: run.value.id,
      cardId: card.id,
      userAnswer: answer,
    })
    result = data.answerCard

    // Overlay-Feedback (richtig/falsch + korrekte Antwort) und Sprite-Animation
    // laufen parallel; wir warten auf beides, bevor der State weiterverarbeitet wird.
    // Schaden für die fliegende Zahl: bei richtiger Antwort der ausgeteilte Schaden
    // (result.damageDealt), bei falscher Antwort der Schaden, den der Gegner austeilt.
    const damageForAnimation = result.correct
      ? result.damageDealt
      : currentCombat.value?.enemy?.baseDamage
    await Promise.all([
      combatViewRef.value?.resolveAnswer({
        correct: result.correct,
        correctAnswer: result.correctAnswer,
      }),
      combatViewRef.value?.playCombatAnimation(result.correct, damageForAnimation),
    ])

    // Server liefert Hand/Gegner-HP/Status jetzt komplett aktualisiert mit —
    // wir übernehmen das 1:1 und markieren nur die neuen Karten für die Fly-in-Animation.
    const previousHandIds = new Set(hand.value.map((c) => c.id))
    const newHand = result.combat.hand.map((c) => ({
      ...c,
      _isNew: !previousHandIds.has(c.id),
    }))

    currentCombat.value = result.combat
    hand.value = newHand

    // Server liefert jetzt auch den aktualisierten Spieler-Zustand direkt mit
    // (Gegenangriff, Perfekt-Runden-Heilung, Level-Up sind hier schon eingerechnet).
    // Wichtig: run.value stammt aus einem Apollo-Ergebnis und ist eingefroren (Object.freeze) —
    // direktes Zuweisen einer Property crasht deshalb. Stattdessen ein neues Objekt bauen.
    if (run.value) {
      run.value = { ...run.value, player: result.player }
    }

    // Heilung erkennen (Perfekt-Runden-Bonus): nur über die HP-Differenz, da der Server
    // keinen expliziten healAmount liefert. Nur relevant, solange der Kampf noch läuft —
    // bei Sieg (Level-Up) wird maxHealth/currentHealth neu skaliert, das ist keine "Heilung".
    if (result.combat.status === 'ACTIVE') {
      const healthDiff = result.player.currentHealth - playerHpBefore
      if (healthDiff > 0) {
        combatViewRef.value?.spawnHealNumber(healthDiff)
        combatViewRef.value?.showPerfectRoundBanner()
      }
    }

    if (result.combat.status === 'WON' || result.combat.status === 'LOST') {
      const dyingTarget = result.combat.status === 'LOST' ? 'player' : 'enemy'
      await combatViewRef.value?.playDeathAnimation(dyingTarget)
      handleCombatEnd(result.combat)
    }
  } catch (err) {
    actionError.value = err.message ?? 'Antwort konnte nicht verarbeitet werden.'
    console.error('onCardPlayed failed:', err)
  }
}

// Freiwilliges Zugende: keine Karte/Antwort, deshalb kein Overlay-Feedback —
// nur der Gegenangriff (Sprite-Animation) und die Hand-Aktualisierung.
async function onEndTurn() {
  actionError.value = null

  try {
    const { data } = await endTurnMutation({ runId: run.value.id })
    const result = data.endTurn

    await combatViewRef.value?.playCombatAnimation(false, currentCombat.value?.enemy?.baseDamage)

    const previousHandIds = new Set(hand.value.map((c) => c.id))
    const newHand = result.combat.hand.map((c) => ({
      ...c,
      _isNew: !previousHandIds.has(c.id),
    }))

    currentCombat.value = result.combat
    hand.value = newHand

    if (run.value) {
      run.value = { ...run.value, player: result.player }
    }

    if (result.combat.status === 'WON' || result.combat.status === 'LOST') {
      const dyingTarget = result.combat.status === 'LOST' ? 'player' : 'enemy'
      await combatViewRef.value?.playDeathAnimation(dyingTarget)
      handleCombatEnd(result.combat)
    }
  } catch (err) {
    actionError.value = err.message ?? 'Runde konnte nicht beendet werden.'
    console.error('onEndTurn failed:', err)
  } finally {
    combatViewRef.value?.finishEndTurn()
  }
}

async function onAbandonRun() {
  try {
    await endRunMutation({ runId: run.value.id, successful: false })
    emit('runEnded', { successful: false })
  } catch (err) {
    actionError.value = err.message ?? 'Run konnte nicht beendet werden.'
  }
}

onUnmounted(() => {
  clearTimeout(eventNotificationTimer)
})
</script>

<style scoped>
.run-notification {
  position: absolute;
  top: 1.5rem;
  left: 50%;
  transform: translateX(-50%);
  z-index: 50;
  background: rgba(20, 15, 10, 0.92);
  color: #fff;
  padding: 0.9rem 1.75rem;
  border-radius: 0.6rem;
  border: 1px solid rgba(255, 255, 255, 0.15);
  font-size: 1.1rem;
  font-weight: 700;
  text-align: center;
  white-space: nowrap;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.35);
  pointer-events: none;
}

.run-notification-enter-active {
  animation: run-notification-in 0.35s ease-out forwards;
}

.run-notification-leave-active {
  animation: run-notification-out 0.3s ease-in forwards;
}

@keyframes run-notification-in {
  0% {
    transform: translateX(-50%) translateY(-20px);
    opacity: 0;
  }
  100% {
    transform: translateX(-50%) translateY(0);
    opacity: 1;
  }
}

@keyframes run-notification-out {
  0% {
    transform: translateX(-50%) translateY(0);
    opacity: 1;
  }
  100% {
    transform: translateX(-50%) translateY(-20px);
    opacity: 0;
  }
}

.character-select {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1.5rem;
  padding: 3rem 1rem;
}

.character-options {
  display: flex;
  gap: 1.5rem;
}

.character-option {
  background: none;
  border: 2px solid transparent;
  border-radius: 0.75rem;
  padding: 0.5rem;
  cursor: pointer;
  transition: border-color 0.2s;
}

.character-option:hover {
  border-color: #4f8ef7;
}

.character-option img {
  width: 6rem;
  height: 6rem;
  image-rendering: pixelated;
  display: block;
}

.run-view {
  height: 100%;
  display: flex;
  flex-direction: column;
  position: relative;
}

.run-loading {
  padding: 1rem;
  color: var(--color-text);
  opacity: 0.7;
}

.run-error {
  color: #dc2626;
  font-size: 0.9rem;
  padding: 0.5rem 1rem;
  margin: 0;
}

.tag-select {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1rem;
  padding: 3rem 1rem;
  text-align: center;
}

.tag-select-hint {
  color: var(--color-text);
  opacity: 0.7;
  font-size: 0.9rem;
  margin: 0;
}

.tag-select-confirm {
  margin-top: 0.5rem;
  padding: 0.6rem 1.5rem;
  border-radius: 0.5rem;
  border: none;
  background: #4f8ef7;
  color: white;
  font-weight: 600;
  cursor: pointer;
}

.tag-select-confirm:hover {
  background: #3f7de0;
}
</style>