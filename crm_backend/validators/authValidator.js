import Joi from 'joi';

// Registration validation schema
export const registerSchema = Joi.object({
  username: Joi.string()
    .alphanum()
    .min(3)
    .max(30)
    .required()
    .messages({
      'string.alphanum': 'Username must only contain alphanumeric characters',
      'string.min': 'Username must be at least 3 characters long',
      'string.max': 'Username cannot exceed 30 characters',
      'any.required': 'Username is required'
    }),
  
  email: Joi.string()
    .email()
    .required()
    .messages({
      'string.email': 'Please provide a valid email address',
      'any.required': 'Email is required'
    }),
  
  password: Joi.string()
    .min(6)
    .max(100)
    .required()
    .messages({
      'string.min': 'Password must be at least 6 characters long',
      'string.max': 'Password cannot exceed 100 characters',
      'any.required': 'Password is required'
    })
});

// Login validation schema (accepts email or username in either field)
export const loginSchema = Joi.object({
  email: Joi.string()
    .trim()
    .min(1)
    .optional()
    .messages({
      'string.empty': 'Email or username is required'
    }),

  username: Joi.string()
    .trim()
    .min(1)
    .optional()
    .messages({
      'string.empty': 'Email or username is required'
    }),
  
  password: Joi.string()
    .required()
    .messages({
      'any.required': 'Password is required'
    }),
  
  company: Joi.string()
    .required()
    .valid('jain-impex', 'ridhi', 'shree-jain-impex', 'vinod-personal', 'naman-personal')
    .messages({
      'any.required': 'Company identifier is required',
      'any.only': 'Invalid company identifier'
    })
}).or('email', 'username').messages({
  'object.missing': 'Email or username is required'
});

// Validation middleware factory
export const validate = (schema) => {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body, {
      abortEarly: false, // Return all errors, not just the first one
      stripUnknown: true // Remove unknown fields
    });

    if (error) {
      const errors = error.details.map(detail => ({
        field: detail.path[0],
        message: detail.message
      }));

      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors
      });
    }

    // Replace req.body with validated and sanitized data
    req.body = value;
    next();
  };
};