import * as MapService from "../../services/map.service.js";
import * as RunService from "../../services/run.service.js";
import * as CombatService from "../../services/combat.service.js";
import * as IndexCardService from "../../services/indexCard.service.js";
import * as RunDeckService from "../../services/runDeck.service.js";
import * as StudyGroupService from "../../services/studyGroup.service.js";
import * as UserModel from "../../models/sql/user.model.js";
import { mapCard } from "./indexCard.resolver.js";
import { withFilter } from "graphql-subscriptions";
import { pubsub } from "../pubsub.js";

const RUN_UPDATED = 'RUN_UPDATED';

function mapField(field) {
  return {
    id: field._id.toString(),
    position: field.position,
    x: field.x,
    y: field.y,
    type: field.type,
    nextFields: field.nextFields || [],
    enemies: (field.enemies || []).map((e) => ({
      id: e._id.toString(),
      name: e.name,
      type: e.type,
      baseHealth: e.base_health,
      baseDamage: e.base_damage,
    })),
  };
}

export const runResolvers = {
  Query: {
    getMap: async (_, __, context) => {
      if (!context.user) {
        throw new Error("Nicht authentifiziert");
      }
      const map = await MapService.getMap();
      if (!map) {
        throw new Error("Map nicht gefunden");
      }
      return {
        id: map._id.toString(),
        name: map.name,
        fields: map.fields.map(mapField),
      };
    },
    getActiveRun: async (_, { studyGroupId }, context) => {
      if (!context.user) {
        throw new Error("Nicht authentifiziert");
      }
      return await RunService.getActiveRun(context.user.id, studyGroupId);
    },
    getRuns: async (_, __, context) => {
      if (!context.user) {
        throw new Error("Nicht authentifiziert");
      }
      return await RunService.getRunHistory(context.user.id);
    },
  },
  Mutation: {
    startRun: async (
      _,
      { studyGroupId, selectedStartFieldPosition, characterId, tags },
      context,
    ) => {
      if (!context.user) {
        throw new Error("Nicht authentifiziert");
      }
      return await RunService.startRun(
        context.user.id,
        studyGroupId,
        selectedStartFieldPosition,
        characterId,
        tags
      );
    },

    endRun: async (_, { runId, successful }, context) => {
      if (!context.user) {
        throw new Error("Nicht authentifiziert");
      }
      return await RunService.endRun(runId, context.user.id, successful);
    },
    moveToField: async (_, { runId, targetPosition }, context) => {
      if (!context.user) {
        throw new Error("Nicht authentifiziert");
      }
      return await RunService.moveToField(
        runId,
        context.user.id,
        targetPosition,
      );
    },

    answerCard: async (_, { runId, cardId, userAnswer }, context) => {
      if (!context.user) {
        throw new Error("Nicht authentifiziert");
      }
      return await CombatService.answerCard(
        runId,
        context.user.id,
        cardId,
        userAnswer,
      );
    },

    endTurn: async (_, { runId }, context) => {
      if (!context.user) throw new Error("Nicht authentifiziert");
      return await CombatService.endTurn(runId, context.user.id);
    },
  },
  Combat: {
    id: (combat) => combat._id.toString(),
    isPlayerTurn: (combat) => combat.is_player_turn,
    status: (combat) => combat.status,
    hand: async (combat) => {
      const cards = await IndexCardService.getIndexCardsByIds(combat.hand);
      return cards.map(mapCard);
    },
    enemy: (combat) => ({
      name: combat.enemy.name,
      type: combat.enemy.type,
      maxHealth: combat.enemy.max_health,
      currentHealth: combat.enemy.current_health,
      baseDamage: combat.enemy.base_damage,
    }),
    deckCount: async (combat) => {
      const runDeck = await RunDeckService.findRunDeck(combat.run_id);
      return runDeck?.deck.length ?? 0;
    },
    discardCount: async (combat) => {
      const runDeck = await RunDeckService.findRunDeck(combat.run_id);
      return runDeck?.discard_pile.length ?? 0;
    },
    fieldPosition: (combat) => combat.field_position,
    // "Level" des Gegners = Spalte (x), aus der sich auch base_health/base_damage
    // in seedMap.js ableiten — NICHT die rohe field_position, die je nach Verzweigung
    // für gleich starke Gegner in derselben Spalte unterschiedlich hoch wäre.
    enemyLevel: async (combat) => {
      const map = await MapService.getMap();
      const field = map.fields.find((f) => f.position === combat.field_position);
      return field ? field.x : 0;
    },
  },
  Subscription: {
    onRunUpdated: {
      subscribe: withFilter(
        () => pubsub.asyncIterableIterator([RUN_UPDATED]),
        (payload, variables) => payload.onRunUpdated.id === variables.runId,
      ),
      resolve: (payload) => payload.onRunUpdated,
    },
  },
  Run: {
    user: (run) => UserModel.findById(run.userId),
    studyGroup: (run) => StudyGroupService.getStudyGroup(run.studyGroupId),
    map: async () => {
      const map = await MapService.getMap(); // es gibt aktuell nur eine Map
      return {
        id: map._id.toString(),
        name: map.name,
        fields: map.fields.map(mapField),
      };
    },
    player: (run) => ({
      level: run.level,
      maxHealth: run.maxHealth,
      currentHealth: run.currentHealth,
    }),
    deck: async (run) => {
      const runDeck = await RunDeckService.findRunDeck(run.id);
      if (!runDeck) return [];
      const cards = await IndexCardService.getIndexCardsByIds(runDeck.deck);
      return cards.map(mapCard);
    },
    discardPile: async (run) => {
      const runDeck = await RunDeckService.findRunDeck(run.id);
      if (!runDeck) return [];
      const cards = await IndexCardService.getIndexCardsByIds(
        runDeck.discard_pile,
      );
      return cards.map(mapCard);
    },
    activeCombat: async (run) => {
      return await CombatService.findActiveCombatOrNull(run.id);
    },
  },
};