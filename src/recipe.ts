import { Prisma } from '@prisma/client';

export type IngredientType = 'flour' | 'water' | 'salt' | 'starter' | 'other';

export interface RecipeIngredient {
  name: string;
  grams: number;
  type: IngredientType;
}

export interface RecipeComponent {
  name: string;
  starterName?: string;
  ingredients: RecipeIngredient[];
}

export interface FlattenedRecipe {
  flour: number;
  water: number;
  salt: number;
  starter: number;
  floursBreakdown: Array<{ name: string; percentage: number }>;
  extraIngredients: Array<{ name: string; grams: number }>;
  startersBreakdown: Array<{ name: string; grams: number }>;
  components: RecipeComponent[];
}

const number = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

const stringArray = (value: unknown): any[] => {
  if (!value) return [];
  if (typeof value === 'string') {
    try {
      return stringArray(JSON.parse(value));
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value : [];
};

const inferType = (name: string): IngredientType => {
  const normalized = name.trim().toLowerCase();
  if (normalized.includes('flour') || normalized.includes('brašn') || normalized.includes('rye') ||
      normalized.includes('wheat') || normalized.includes('manitoba') || normalized.includes('spelt') ||
      normalized.includes('heljda') || normalized.includes('semolina')) return 'flour';
  if (normalized === 'water' || normalized === 'voda') return 'water';
  if (normalized === 'salt' || normalized.includes('sea salt') || normalized === 'sol') return 'salt';
  if (normalized.includes('starter') || normalized.includes('kvas')) return 'starter';
  return 'other';
};

export function normalizeComponents(value: unknown): RecipeComponent[] {
  return stringArray(value).flatMap((raw, index) => {
    if (!raw || typeof raw !== 'object') return [];
    const name = String(raw.name || '').trim();
    const ingredients = stringArray(raw.ingredients).flatMap((ingredient) => {
      if (!ingredient || typeof ingredient !== 'object') return [];
      const ingredientName = String(ingredient.name || '').trim();
      if (!ingredientName) return [];
      const rawType = String(ingredient.type || '').toLowerCase();
      const type: IngredientType = ['flour', 'water', 'salt', 'starter', 'other'].includes(rawType)
        ? rawType as IngredientType
        : inferType(ingredientName);
      return [{ name: ingredientName, grams: number(ingredient.grams), type }];
    });
    return [{ name: name || `Component ${index + 1}`, starterName: raw.starterName ? String(raw.starterName) : undefined, ingredients }];
  }).filter(component => component.ingredients.length > 0);
}

export function flattenRecipe(recipe: any): FlattenedRecipe {
  let components = normalizeComponents(recipe?.components);

  if (components.length === 0) {
    const flour = number(recipe?.flour);
    const flours = stringArray(recipe?.floursBreakdown)
      .filter(item => item?.name && number(item.percentage) > 0);
    const flourIngredients = flours.length > 0
      ? flours.map(item => ({
          name: String(item.name),
          grams: flour * number(item.percentage) / 100,
          type: 'flour' as IngredientType,
        }))
      : flour > 0 ? [{ name: 'Bread Flour', grams: flour, type: 'flour' as IngredientType }] : [];
    const starter = number(recipe?.starter);
    components = [{
      name: 'Dough',
      starterName: recipe?.starterName || 'default',
      ingredients: [
        ...flourIngredients,
        ...(number(recipe?.water) > 0 ? [{ name: 'Water', grams: number(recipe?.water), type: 'water' as IngredientType }] : []),
        ...(number(recipe?.salt) > 0 ? [{ name: 'Salt', grams: number(recipe?.salt), type: 'salt' as IngredientType }] : []),
        ...(starter > 0 ? [{ name: 'Starter', grams: starter, type: 'starter' as IngredientType }] : []),
        ...stringArray(recipe?.extraIngredients)
          .filter(item => item?.name && number(item.grams) > 0)
          .map(item => ({ name: String(item.name), grams: number(item.grams), type: 'other' as IngredientType })),
      ],
    }];
  }

  const totals = {
    flour: 0,
    water: 0,
    salt: 0,
    starter: 0,
    flours: {} as Record<string, number>,
    extras: {} as Record<string, number>,
    starters: {} as Record<string, number>,
  };

  for (const component of components) {
    for (const ingredient of component.ingredients) {
      const grams = number(ingredient.grams);
      if (ingredient.type === 'flour') {
        totals.flour += grams;
        totals.flours[ingredient.name] = (totals.flours[ingredient.name] || 0) + grams;
      } else if (ingredient.type === 'water') totals.water += grams;
      else if (ingredient.type === 'salt') totals.salt += grams;
      else if (ingredient.type === 'starter') {
        totals.starter += grams;
        const starterName = (!component.starterName || component.starterName === 'default')
          ? 'Standard Sourdough Starter'
          : component.starterName;
        totals.starters[starterName] = (totals.starters[starterName] || 0) + grams;
      } else {
        totals.extras[ingredient.name] = (totals.extras[ingredient.name] || 0) + grams;
      }
    }
  }

  return {
    flour: totals.flour,
    water: totals.water,
    salt: totals.salt,
    starter: totals.starter,
    floursBreakdown: Object.entries(totals.flours).map(([name, grams]) => ({
      name,
      percentage: totals.flour > 0 ? grams / totals.flour * 100 : 0,
    })),
    extraIngredients: Object.entries(totals.extras).map(([name, grams]) => ({ name, grams })),
    startersBreakdown: Object.entries(totals.starters).map(([name, grams]) => ({ name, grams })),
    components,
  };
}

export function recipeCreateData(input: any) {
  if (Array.isArray(input?.components) && input.components.length > 0) {
    const invalid = input.components.some((component: any) =>
      !component || typeof component !== 'object' || !String(component.name || '').trim() ||
      !Array.isArray(component.ingredients) || component.ingredients.length === 0 ||
      component.ingredients.some((ingredient: any) =>
        !ingredient || !String(ingredient.name || '').trim() ||
        !Number.isFinite(Number(ingredient.grams)) || Number(ingredient.grams) < 0));
    if (invalid) {
      throw new Error('Each component needs a name and at least one named ingredient with a non-negative weight');
    }
  }
  const explicit = normalizeComponents(input?.components);
  if (explicit.length === 0 && Array.isArray(input?.components) && input.components.length > 0) {
    throw new Error('Each component needs a name and at least one valid ingredient');
  }
  const source = explicit.length > 0 ? { components: explicit } : input;
  const flat = flattenRecipe(source);
  return {
    flour: flat.flour,
    water: flat.water,
    salt: flat.salt,
    starter: flat.starter,
    starterName: explicit.length > 0
      ? (explicit.find(component => component.ingredients.some(item => item.type === 'starter'))?.starterName || 'default')
      : (input?.starterName || 'default'),
    extraIngredients: flat.extraIngredients,
    floursBreakdown: flat.floursBreakdown,
    components: explicit.length > 0
      ? explicit as unknown as Prisma.InputJsonValue
      : Prisma.DbNull,
  };
}
