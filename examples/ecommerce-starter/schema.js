/**
 * Values the store owner may edit.
 * Only keys marked public:true are returned to the storefront.
 * Keep prices numeric and validate them before publishing.
 */
export const storeSchema = {
  "store.name": {
    type: "string",
    default: "Atlas Market",
    maxLength: 80,
    public: true
  },
  "store.tagline": {
    type: "string",
    default: "Useful things, thoughtfully selected.",
    maxLength: 160,
    public: true
  },
  "store.currency": {
    type: "string",
    default: "USD",
    maxLength: 3,
    public: true,
    validate: (value) => /^[A-Z]{3}$/.test(value) || "Currency must be a 3-letter ISO code."
  },
  "store.announcement": {
    type: "string",
    default: "Free shipping on orders over $50.",
    maxLength: 180,
    public: true
  },
  "products.catalog": {
    type: "array",
    default: [
      {
        "id": "canvas-bag",
        "name": "Everyday Canvas Bag",
        "description": "A durable everyday carry-all.",
        "price": 24
      },
      {
        "id": "ceramic-mug",
        "name": "Handmade Ceramic Mug",
        "description": "A simple mug for your daily coffee.",
        "price": 18
      }
    ],
    public: true,
    validate: (items) => {
      if (items.length > 100) return "The catalog cannot contain more than 100 products.";
      const ids = new Set();
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return "Each product must be an object.";
        if (typeof item.id !== "string" || !/^[a-z0-9-]{1,64}$/.test(item.id)) return "Each product needs a safe id.";
        if (ids.has(item.id)) return "Product ids must be unique.";
        ids.add(item.id);
        if (typeof item.name !== "string" || item.name.length < 1 || item.name.length > 100) return "Product names must be 1-100 characters.";
        if (typeof item.description !== "string" || item.description.length > 500) return "Product descriptions must be at most 500 characters.";
        if (typeof item.price !== "number" || !Number.isFinite(item.price) || item.price < 0 || item.price > 1000000) return "Product prices must be between 0 and 1,000,000.";
      }
      return true;
    }
  }
};
